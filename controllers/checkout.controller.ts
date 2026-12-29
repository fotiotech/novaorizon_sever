import type { Request, Response } from "express";
import { connection } from "../config/db.js";
import { expireUnconfirmedSellerFulfillments } from "../utils/seller-fulfillment.js";
import { isInsideReturnWindow } from "../utils/return-window.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { consumeRateLimit, getClientIp } from "../utils/rate-limit.js";
import {
  createMonetbilLink,
  isMonetbilPaymentConfigured,
  MONETBIL_OPERATORS,
} from "../utils/monetbil.js";
import {
  isDocumentDownload,
  sendInvoiceDocument,
} from "../utils/invoice-document.js";
import {
  previewCartDiscounts,
  recordPromotionUsage,
  validatePromotionCode,
  type Cart as PromotionCart,
  type CustomerContext,
} from "../utils/promotions.service.js";
import Order from "../models/Order.js";
import Shipping from "../models/Shipping.js";
import { PaymentMethod } from "../models/PaymentMethod.js";
import Invoice from "../models/Invoice.js";
import { releaseOrderReservations, restockOrderItem } from "../utils/inventory.js";
import {
  notifyAdmins,
  notifyCustomerAboutOrderUpdate,
} from "../utils/notification.service.js";
import { normalizeOrderStatus } from "../utils/order-lifecycle.js";
import {
  createCheckoutOrder,
  getCheckoutOrder,
  type CheckoutActor,
} from "../utils/checkout.service.js";

/** Storefront checkout — customer or guest. */

function actorFrom(req: Request): CheckoutActor {
  const guestId =
    (req as any).cookies?.guestId ?? (req as any).cookies?.cart_sid ?? null;

  return {
    userId: req.user?.id ?? null,
    guestId: req.user?.id ? null : guestId,
    email: req.user?.email ?? null,
    name: req.user?.name ?? null,
  } as CheckoutActor;
}

export async function createOrder(req: Request, res: Response): Promise<void> {
  const actor = actorFrom(req);

  const limit = consumeRateLimit(
    `checkout:${actor.userId ?? actor.guestId ?? "anonymous"}`,
    20,
    60 * 60 * 1000,
  );
  if (!limit.ok) {
    throw new AppError(
      "Too many checkout attempts. Please try again later.",
      429,
    );
  }

  const result = await createCheckoutOrder(req.body ?? {}, actor);
  if (!result.success) {
    res.status(400).json({ error: result.error });
    return;
  }

  if (!result.reused && actor.userId) {
    void notifyCustomerAboutOrderUpdate({
      userId: actor.userId,
      orderNumber: result.order.orderNumber,
      title: "Order placed",
      message: `Your order #${result.order.orderNumber} was placed successfully.`,
      type: "order",
      data: {
        orderStatus: result.order.orderStatus,
        paymentStatus: result.order.paymentStatus,
      },
    }).catch((error) => {
      console.error("[createOrder] customer notification failed:", error);
    });
  }

  res.status(result.reused ? 200 : 201).json({
    success: true,
    data: { order: result.order, reused: result.reused },
  });
}

export async function getOrder(req: Request, res: Response): Promise<void> {
  const orderNumber = String(req.params.orderNumber ?? "");
  if (!orderNumber) {
    throw new ValidationError({ orderNumber: ["orderNumber is required"] });
  }

  await connection();
  await expireUnconfirmedSellerFulfillments();
  const order = await getCheckoutOrder(orderNumber, actorFrom(req));
  if (!order) throw new AppError("Order not found", 404);

  res.json({ data: order });
}
/* --------------------------- start a payment ---------------------------- */

const OPERATORS = new Set<string>(MONETBIL_OPERATORS);

export async function startOrderPayment(
  req: Request,
  res: Response,
): Promise<void> {
  const actor = actorFrom(req);
  const orderNumber = String(req.params.orderNumber ?? "");
  const operator = String(req.body?.operator ?? "");

  if (!OPERATORS.has(operator)) {
    throw new ValidationError({ operator: ["Unsupported mobile money operator"] });
  }
  if (!isMonetbilPaymentConfigured()) {
    throw new AppError(
      "Mobile money payments are not configured yet. Please contact support.",
      503,
    );
  }

  const limit = consumeRateLimit(
    `monetbil-start:${orderNumber}`,
    10,
    10 * 60 * 1000,
  );
  if (!limit.ok) {
    throw new AppError(
      "Too many payment attempts. Please try again later.",
      429,
    );
  }

  await connection();
  await expireUnconfirmedSellerFulfillments();
  const order: any = await Order.findOne({ orderNumber }).lean();
  if (!order) throw new AppError("Order not found.", 404);

  const owns =
    (actor.userId && order.userId && String(order.userId) === String(actor.userId)) ||
    (!actor.userId && order.guestId && String(order.guestId) === String(actor.guestId));
  if (!owns) throw new AppError("Order not found.", 404);

  if (order.paymentMethod !== "MobileMoney") {
    throw new AppError(
      "This order was not created for mobile money payment.",
      409,
    );
  }
  if (order.paymentStatus === "paid") {
    throw new AppError("This order is already paid.", 409);
  }
  if (
    order.paymentStatus === "refunded" ||
    order.paymentStatus === "cancelled"
  ) {
    throw new AppError("This order can no longer be paid.", 409);
  }

  const amount = Number(order.total);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new AppError("This order has no payable total.", 400);
  }

  let phone: string | undefined;
  if (order.paymentMethodId) {
    const method: any = await PaymentMethod.findOne({
      _id: order.paymentMethodId,
      userId: order.userId,
      methodType: "MobileMoney",
    })
      .select("details.phoneNumber")
      .lean();
    phone = method?.details?.phoneNumber;
  }
  phone ??= order.paymentPhone || undefined;

  const paymentUrl = await createMonetbilLink({
    amount,
    orderNumber: order.orderNumber,
    operator,
    phone,
    firstName: order.firstName || "Customer",
    lastName: order.lastName || "Customer",
    email: order.email,
  });

  res.json({ data: { paymentUrl, amount } });
}
/* ------------------------- promotions preview --------------------------- */

function readPromoBody(req: Request): {
  cart: PromotionCart;
  ctx: CustomerContext;
  codes: string[];
  selectedIds?: string[];
} {
  const body = req.body ?? {};
  const cart: PromotionCart = {
    items: Array.isArray(body.cart?.items) ? body.cart.items : [],
    subtotal: Number(body.cart?.subtotal) || 0,
    shippingCost: Number(body.cart?.shippingCost) || 0,
  };
  const ctx: CustomerContext = {
    customerId: req.user?.id ?? body.ctx?.customerId ?? null,
    customerGroupIds: Array.isArray(body.ctx?.customerGroupIds)
      ? body.ctx.customerGroupIds
      : [],
  };
  const codes = Array.isArray(body.codes)
    ? body.codes.map((c: unknown) => String(c))
    : [];
  const selectedIds = Array.isArray(body.selectedIds)
    ? body.selectedIds.map((c: unknown) => String(c))
    : undefined;

  return { cart, ctx, codes, selectedIds };
}

export async function previewPromotions(
  req: Request,
  res: Response,
): Promise<void> {
  const { cart, ctx, codes, selectedIds } = readPromoBody(req);
  const result = await previewCartDiscounts(cart, ctx, codes, selectedIds);
  res.json({ data: result });
}

export async function validatePromoCode(
  req: Request,
  res: Response,
): Promise<void> {
  const { cart, ctx } = readPromoBody(req);
  const code = String(req.body?.code ?? "");
  const result = await validatePromotionCode(code, cart, ctx);
  res.json({ data: result });
}
export async function recordPromoUsage(
  req: Request,
  res: Response,
): Promise<void> {
  const body = req.body ?? {};
  const orderId = String(body.orderId ?? "");
  const applied = Array.isArray(body.applied) ? body.applied : [];

  if (!orderId) throw new ValidationError({ orderId: ["orderId is required"] });

  const result = await recordPromotionUsage(
    orderId,
    applied,
    req.user?.id ?? null,
  );
  res.json({ data: result });
}
/* ---------------------------- customer orders --------------------------- */

/** GET /api/checkout/orders — the caller's own orders (newest first). */
export async function listMyOrders(
  req: Request,
  res: Response,
): Promise<void> {
  const actor = actorFrom(req);
  if (!actor.userId && !actor.guestId) {
    res.json({ data: { orders: [], total: 0 } });
    return;
  }

  await connection();
  await expireUnconfirmedSellerFulfillments();

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const skip = (page - 1) * limit;

  const filter: Record<string, any> = actor.userId
    ? { userId: actor.userId }
    : { guestId: actor.guestId };

  const escapeRegex = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");


  const orderNumber = String(req.query.orderNumber ?? "").trim();
  if (orderNumber) {
    filter.orderNumber = new RegExp(escapeRegex(orderNumber), "i");
  }
  if (req.query.orderStatus) filter.orderStatus = String(req.query.orderStatus);
  if (req.query.paymentStatus)
    filter.paymentStatus = String(req.query.paymentStatus);
  if (req.query.carrier)
    filter["shippingAddress.carrier"] = String(req.query.carrier);

  const dateFrom = req.query.dateFrom ? new Date(String(req.query.dateFrom)) : null;
  const dateTo = req.query.dateTo ? new Date(String(req.query.dateTo)) : null;
  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = dateFrom;
    if (dateTo) filter.createdAt.$lte = dateTo;
  }

  const search = String(req.query.search ?? "").trim();
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { orderNumber: re },
      { email: re },
      { firstName: re },
      { lastName: re },
    ];
  }

  const [orders, total] = await Promise.all([
    Order.find(filter)
      .populate("billingAddressId paymentMethodId")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Order.countDocuments(filter),
  ]);

  res.json({
    data: {
      orders: JSON.parse(JSON.stringify(orders)),
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  });
}

/** POST /api/checkout/orders/:orderNumber/return — customer requests a return. */
export async function requestOrderReturn(
  req: Request,
  res: Response,
): Promise<void> {
  const actor = actorFrom(req);
  const orderNumber = String(req.params.orderNumber ?? "");
  const reason = String(req.body?.reason ?? "Customer requested a return")
    .trim()
    .slice(0, 1000);

  if (!reason) throw new ValidationError({ reason: ["Please enter a reason"] });

  await connection();
  await expireUnconfirmedSellerFulfillments();
  const order: any = await Order.findOne({ orderNumber });
  if (!order) throw new AppError("Order not found", 404);

  const owns =
    (actor.userId && order.userId && String(order.userId) === String(actor.userId)) ||
    (!actor.userId && order.guestId && String(order.guestId) === String(actor.guestId));
  if (!owns) throw new AppError("Order not found", 404);

  if (["returned", "cancelled", "return_requested"].includes(order.orderStatus)) {
    throw new AppError(
      "This order is already in a return or cancellation flow.",
      409,
    );
  }
  if (normalizeOrderStatus(order.orderStatus) !== "delivered") {
    throw new AppError("Only delivered orders can be returned.", 409);
  }
  if (order.paymentStatus !== "paid") {
    throw new AppError("Only paid orders can be returned or refunded.", 400);
  }
  if (order.deliveredAt && !isInsideReturnWindow(new Date(order.deliveredAt))) {
    throw new AppError("The 15-business-day return window for this order has closed.", 409);
  }

  order.orderStatus = "return_requested";
  order.returnStatus = "requested";
  order.returnReason = reason;
  const now = new Date();
  order.returnRequestedAt = now;
  for (const group of order.sellerFulfillments ?? []) {
    if (group.status === "delivered") {
      group.returnStatus = "requested";
      group.returnStatusNote = reason;
    }
  }
  order.statusHistory = [
    ...(order.statusHistory ?? []),
    { status: "return_requested", at: now, note: reason },
  ];
  await order.save();

  void notifyCustomerAboutOrderUpdate({
    userId: order.userId,
    orderNumber: order.orderNumber,
    title: "Return request received",
    message: `Your return request for order #${order.orderNumber} was submitted for review.`,
    type: "order",
    data: { returnStatus: "requested", orderStatus: "return_requested" },
  }).catch((err) => {
    console.error("[requestOrderReturn] customer notification failed:", err);
  });

  res.json({ success: true, data: JSON.parse(JSON.stringify(order)) });
}

/** POST /api/checkout/orders/:orderNumber/cancel — customer cancels an unshipped order. */
export async function cancelMyOrder(
  req: Request,
  res: Response,
): Promise<void> {
  const actor = actorFrom(req);
  const orderNumber = String(req.params.orderNumber ?? "");
  const reason = String(req.body?.reason ?? "Customer requested cancellation")
    .trim()
    .slice(0, 1000);

  if (!reason) throw new ValidationError({ reason: ["Please enter a reason"] });

  await connection();
  const order: any = await Order.findOne({ orderNumber });
  if (!order) throw new AppError("Order not found", 404);

  const owns =
    (actor.userId && order.userId && String(order.userId) === String(actor.userId)) ||
    (!actor.userId && order.guestId && String(order.guestId) === String(actor.guestId));
  if (!owns) throw new AppError("Order not found", 404);

  const currentStatus = normalizeOrderStatus(order.orderStatus);
  if (!currentStatus || !["pending", "confirmed", "processing"].includes(currentStatus)) {
    throw new AppError("Only unshipped orders can be cancelled.", 409);
  }
  if (order.inventoryStatus === "processing" || order.inventoryStatus === "shortage") {
    throw new AppError(
      "This order is being prepared or its stock is being reconciled. Contact support to cancel it.",
      409,
    );
  }
  if (order.paymentStatus === "refunded" || order.paymentStatus === "cancelled") {
    throw new AppError("This order can no longer be cancelled.", 409);
  }

  const now = new Date();
  const isPaid = order.paymentStatus === "paid";
  const updated = await Order.findOneAndUpdate(
    {
      _id: order._id,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      $or: [
        { inventoryStatus: order.inventoryStatus },
        { inventoryStatus: { $exists: false } },
      ],
    },
    {
      $set: {
        orderStatus: "cancelled",
        cancelledAt: now,
        cancellationReason: reason,
        paymentStatus: isPaid ? "paid" : "cancelled",
        refundAmount: isPaid ? Number(order.total) || 0 : 0,
        refundStatus: isPaid ? "pending" : "not_applicable",
        ...(!isPaid
          ? {
              "sellerFulfillments.$[store].status": "cancelled",
              "sellerFulfillments.$[store].codStatus": "not_collected",
              "sellerFulfillments.$[store].payment.status": "cancelled",
              "sellerFulfillments.$[store].payment.payout.status": "not_applicable",
            }
          : {}),
      },
      $push: {
        statusHistory: {
          status: "cancelled",
          at: now,
          by: actor.userId ?? null,
          note: reason,
        },
      },
    },
    {
      new: true,
      runValidators: true,
      ...(!isPaid ? { arrayFilters: [{ "store.sellerId": { $exists: true } }] } : {}),
    },
  );
  if (!updated) {
    throw new AppError(
      "The order changed while you were cancelling it. Refresh and try again.",
      409,
    );
  }

  try {
    if (order.inventoryStatus === "deducted" || order.inventoryDeducted === true) {
      for (const item of order.products ?? []) await restockOrderItem(item);
    } else {
      await releaseOrderReservations(order);
    }
  } catch (error) {
    console.error("[cancelMyOrder] inventory update failed:", error);
  }

  void notifyAdmins(
    "order",
    `Order #${orderNumber} was cancelled by the customer — ${reason}`,
  ).catch((error) => {
    console.error("[cancelMyOrder] admin notification failed:", error);
  });
  void notifyCustomerAboutOrderUpdate({
    userId: order.userId,
    orderNumber,
    title: "Order cancelled",
    message: isPaid
      ? `Order #${orderNumber} was cancelled. Your ${_priceForNotification(Number(order.total) || 0)} refund is pending.`
      : `Order #${orderNumber} was cancelled and will not be processed.`,
    type: "order",
    data: {
      orderStatus: "cancelled",
      refundStatus: isPaid ? "pending" : "not_applicable",
      refundAmount: isPaid ? Number(order.total) || 0 : 0,
    },
  }).catch((error) => {
    console.error("[cancelMyOrder] customer notification failed:", error);
  });

  res.json({ success: true, data: JSON.parse(JSON.stringify(updated)) });
}

function _priceForNotification(amount: number): string {
  return `${Math.round(amount).toLocaleString("en-US")} CFA`;
}

/* ------------------------------- invoices ------------------------------- */

async function ownsOrder(
  orderNumber: string,
  actor: ReturnType<typeof actorFrom>,
): Promise<any | null> {
  await connection();
  const order: any = await Order.findOne({ orderNumber }).lean();
  if (!order) return null;

  const owns =
    (actor.userId && order.userId && String(order.userId) === String(actor.userId)) ||
    (!actor.userId && order.guestId && String(order.guestId) === String(actor.guestId));

  return owns ? order : null;
}

/** GET /api/checkout/orders/:orderNumber/invoice */
export async function getMyInvoice(
  req: Request,
  res: Response,
): Promise<void> {
  const orderNumber = String(req.params.orderNumber ?? "");
  const order = await ownsOrder(orderNumber, actorFrom(req));
  if (!order) throw new AppError("Invoice not found.", 404);

  const invoice: any = await Invoice.findOne({ orderNumber }).lean();
  if (!invoice) throw new AppError("Invoice not found.", 404);

  res.json({ data: JSON.parse(JSON.stringify(invoice)) });
}

/** GET /api/checkout/invoices/:invoiceNumber/download */
export async function downloadMyInvoice(
  req: Request,
  res: Response,
): Promise<void> {
  const invoiceNumber = String(req.params.invoiceNumber ?? "");

  await connection();
  const invoice: any = await Invoice.findOne({ invoiceNumber }).lean();
  if (!invoice) throw new AppError("Invoice not found.", 404);

  const order = await ownsOrder(String(invoice.orderNumber), actorFrom(req));
  if (!order) throw new AppError("Invoice not found.", 404);

  res.json({
    data: {
      invoiceNumber: invoice.invoiceNumber,
      orderNumber: invoice.orderNumber,
      issuedAt: new Date(invoice.issuedAt).toLocaleDateString(),
      customer: `${invoice.firstName} ${invoice.lastName}`,
      email: invoice.email,
      billingAddress: invoice.billingAddress,
      shippingAddress: invoice.shippingAddress,
      products: invoice.products,
      subtotal: invoice.subtotal,
      tax: invoice.tax,
      shippingCost: invoice.shippingCost,
      discount: invoice.discount,
      total: invoice.total,
      paymentMethod: invoice.paymentMethod,
    },
  });
}

/**
 * GET /api/checkout/invoices/:invoiceNumber/document — printable HTML invoice.
 * Customers may only download invoices that belong to their own order.
 */
export async function downloadMyInvoiceDocument(
  req: Request,
  res: Response,
): Promise<void> {
  const invoiceNumber = String(req.params.invoiceNumber ?? "");

  await connection();
  const invoice: any = await Invoice.findOne({ invoiceNumber }).lean();
  if (!invoice) throw new AppError("Invoice not found.", 404);

  const order = await ownsOrder(String(invoice.orderNumber), actorFrom(req));
  if (!order) throw new AppError("Invoice not found.", 404);

  sendInvoiceDocument(res, invoice, { download: isDocumentDownload(req) });
}

/* ------------------------------ order tracking --------------------------- */

function normalizeContactPhone(value: unknown): string {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 9) digits = `237${digits}`;
  return digits;
}

/**
 * POST /api/checkout/track — public guest/customer order tracking.
 * The caller must know the order email or phone; the response intentionally
 * omits addresses, totals and every other piece of PII.
 */
export async function trackOrder(req: Request, res: Response): Promise<void> {
  const ip = getClientIp(req as any);
  const limit = consumeRateLimit(`track-order:${ip}`, 15, 10 * 60 * 1000);
  if (!limit.ok) {
    throw new AppError("Too many tracking requests. Please try again later.", 429);
  }

  const orderNumber = String(req.body?.orderNumber ?? "").trim().slice(0, 80);
  const contact = String(req.body?.contact ?? "").trim().slice(0, 200);
  if (!orderNumber || !contact) {
    throw new ValidationError({
      orderNumber: orderNumber ? undefined : ["orderNumber is required"],
      contact: contact ? undefined : ["contact is required"],
    });
  }

  await connection();
  const order: any = await Order.findOne({ orderNumber }).lean();
  if (!order) throw new AppError("Order not found", 404);

  const contactEmail = contact.toLowerCase();
  const contactPhone = normalizeContactPhone(contact);
  const emailMatches =
    Boolean(order.email) && String(order.email).trim().toLowerCase() === contactEmail;
  const phones = [order.customerPhone, order.paymentPhone]
    .map(normalizeContactPhone)
    .filter((phone) => phone.length >= 7);
  const phoneMatches =
    contactPhone.length >= 7 && phones.includes(contactPhone);

  if (!emailMatches && !phoneMatches) throw new AppError("Order not found", 404);

  const shipping: any = await Shipping.findOne({ orderId: order._id })
    .sort({ createdAt: -1 })
    .lean();

  res.json({
    data: {
      orderNumber: String(order.orderNumber),
      orderStatus: String(order.orderStatus ?? ""),
      paymentStatus: String(order.paymentStatus ?? ""),
      shippingStatus: String(order.shippingStatus ?? "pending"),
      trackingNumber: shipping?.trackingNumber
        ? String(shipping.trackingNumber)
        : null,
      carrier: shipping?.carrier
        ? String(shipping.carrier)
        : order.shippingAddress?.carrier
          ? String(order.shippingAddress.carrier)
          : null,
      statusHistory: (order.statusHistory ?? []).map((event: any) => ({
        status: String(event.status ?? ""),
        ...(event.at ? { at: new Date(event.at).toISOString() } : {}),
        ...(event.note ? { note: String(event.note) } : {}),
      })),
      createdAt: order.createdAt ? new Date(order.createdAt).toISOString() : null,
    },
  });
}
