import type { Request, Response } from "express";
import mongoose from "mongoose";
import Order from "../models/Order.js";
import Shipping from "../models/Shipping.js";
import Carrier from "../models/Carrier.js";
import Transaction from "../models/Transaction.js";
import Cart from "../models/Cart.js";
import Product from "../models/Product.js";
import {
  deductOrderItem,
  releaseOrderReservations,
  restockOrderItem,
} from "../utils/inventory.js";
import { recordAudit } from "../utils/audit-log.js";
import {
  canTransition,
  nextStatuses,
  normalizeOrderStatus,
  STATUS_TIMESTAMP_FIELD,
  type OrderLifecycleStatus,
} from "../utils/order-lifecycle.js";
import {
  confirmOrderAfterPayment,
  recordOrderIncome,
} from "../utils/order-service.js";
import {
  notifyAdmins,
  notifyAdminsAboutPaymentSuccess,
  notifyCustomerAboutOrderUpdate,
} from "../utils/notification.service.js";
import Invoice from "../models/Invoice.js";
import "../models/Address.js";
import "../models/PaymentMethod.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { isInsideReturnWindow } from "../utils/return-window.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function getProductQuantity(product: any): number {
  return Number(product?.quantity ?? 0);
}

/* ------------------------------- helpers -------------------------------- */

function cleanText(value: unknown, max = 200): string {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

const SHIPPING_METHODS = new Set(["standard", "express", "overnight"]);
const TRACKING_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function randomTrackingChars(length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += TRACKING_CHARS.charAt(Math.floor(Math.random() * TRACKING_CHARS.length));
  }
  return out;
}

async function generateUniqueTrackingNumber(): Promise<string> {
  const date = new Date().toISOString().slice(2, 10).replace(/-/g, "");
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `NVX${date}${randomTrackingChars(6)}`;
    if (!(await Shipping.exists({ trackingNumber: candidate }))) return candidate;
  }
  return `NVX${date}${Date.now().toString(36).toUpperCase()}${randomTrackingChars(4)}`;
}

/**
 * Creates or updates the single `Shipping` document for an order and marks the
 * order as shipped. Idempotent by `orderId`.
 */
async function upsertOrderShipment(
  order: any,
  input: Record<string, any>,
): Promise<any> {
  const existing: any = await Shipping.findOne({ orderId: order._id }).lean();
  const now = new Date();

  let carrier =
    cleanText(input.carrier, 120) ||
    cleanText(existing?.carrier, 120) ||
    cleanText(order.shippingAddress?.carrier, 120) ||
    "Novaorizon";
  let carrierId = order.carrierId ?? existing?.carrierId ?? null;
  if (
    input.carrierId !== undefined &&
    input.carrierId !== null &&
    cleanText(input.carrierId, 40)
  ) {
    const rawCarrierId = cleanText(input.carrierId, 40);
    if (!mongoose.Types.ObjectId.isValid(rawCarrierId)) {
      throw new ValidationError({ carrierId: ["Invalid carrier id"] });
    }
    const carrierDoc: any = await Carrier.findById(rawCarrierId)
      .select("name")
      .lean();
    if (!carrierDoc) throw new ValidationError({ carrierId: ["Carrier not found"] });
    carrier = cleanText(carrierDoc.name, 120) || carrier;
    carrierId = carrierDoc._id;
  }

  let shippingMethod = String(existing?.shippingMethod ?? "standard");
  if (input.shippingMethod !== undefined) {
    const method = cleanText(input.shippingMethod, 30);
    if (!SHIPPING_METHODS.has(method)) {
      throw new ValidationError({
        shippingMethod: ["Shipping method must be standard, express or overnight"],
      });
    }
    shippingMethod = method;
  }

  let trackingNumber =
    cleanText(input.trackingNumber, 120) || cleanText(existing?.trackingNumber, 120);
  if (trackingNumber) {
    const conflict = await Shipping.exists({
      trackingNumber,
      ...(existing ? { _id: { $ne: existing._id } } : {}),
    });
    if (conflict) {
      throw new AppError(
        "This tracking number is already assigned to another shipment.",
        409,
      );
    }
  } else {
    trackingNumber = await generateUniqueTrackingNumber();
  }

  const shippingAddress = {
    street:
      cleanText(order.shippingAddress?.street, 300) ||
      cleanText(order.billingAddress?.street, 300) ||
      "N/A",
    city:
      cleanText(order.shippingAddress?.city, 120) ||
      cleanText(order.billingAddress?.city, 120) ||
      "N/A",
    region:
      cleanText(order.shippingAddress?.region, 120) ||
      cleanText(order.billingAddress?.region, 120) ||
      "N/A",
    postalCode:
      cleanText((order.shippingAddress as any)?.postalCode, 40) ||
      cleanText((order.billingAddress as any)?.postalCode, 40) ||
      "N/A",
    country:
      cleanText(order.shippingAddress?.country, 80) ||
      cleanText(order.billingAddress?.country, 80) ||
      "N/A",
  };

  const shipping = await Shipping.findOneAndUpdate(
    { orderId: order._id },
    {
      $set: {
        userId: order.userId ?? null,
        address: shippingAddress,
        trackingNumber,
        carrier,
        shippingMethod,
        shippingCost: Math.max(0, Number(order.shippingCost) || 0),
        shippedAt: existing?.shippedAt ?? now,
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );

  const orderPatch: Record<string, any> = {
    shippingStatus: "shipped",
    shippingDate: existing?.shippedAt ?? now,
    "shippingAddress.carrier": carrier,
  };
  if (carrierId) orderPatch.carrierId = carrierId;
  await Order.updateOne({ _id: order._id }, { $set: orderPatch });

  return shipping;
}

async function deductInventoryForOrder(order: any): Promise<void> {
  const claim = await Order.updateOne(
    { _id: order._id, inventoryStatus: "pending" },
    { $set: { inventoryStatus: "processing" } },
  );
  if (claim.modifiedCount === 0) return;

  let shortage = false;
  for (const item of order.products ?? []) {
    const outcome = await deductOrderItem(item);
    if (outcome === "shortage") shortage = true;
  }

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        inventoryDeducted: !shortage,
        inventoryStatus: shortage ? "shortage" : "deducted",
      },
    },
  );
}

async function createInvoiceForOrder(order: any): Promise<void> {
  try {
    const existing = await Invoice.findOne({
      orderNumber: order.orderNumber,
    }).lean();
    if (existing) return;

    const year = new Date().getFullYear();
    const random = Math.random().toString(36).substring(2, 8).toUpperCase();
    const invoiceNumber = `INV-${year}-${random}`;

    await Invoice.create({
      invoiceNumber,
      orderNumber: order.orderNumber,
      orderId: order._id,
      userId: order.userId,
      email: order.email,
      firstName: order.firstName,
      lastName: order.lastName,
      products: order.products,
      subtotal: order.subtotal,
      tax: order.tax,
      shippingCost: order.shippingCost,
      discount: order.discount,
      total: order.total,
      billingAddress: order.billingAddress,
      shippingAddress: order.shippingAddress,
      paymentMethod: order.paymentMethod,
      notes: order.notes,
      status: "paid",
      issuedAt: new Date(),
      paidAt: new Date(),
    });
  } catch (err) {
    console.error("[createInvoiceForOrder]", err);
  }
}

/* ------------------------------ findOrders ------------------------------ */

export async function findOrders(req: Request, res: Response): Promise<void> {
  await connection();

  const {
    orderNumber,
    userId,
    page = "1",
    limit = "10",
    orderStatus,
    paymentStatus,
    search,
    dateFrom,
    dateTo,
    carrier,
  } = req.query as Record<string, string | undefined>;

  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const query: Record<string, any> = {};

  if (orderNumber) query.orderNumber = new RegExp(orderNumber, "i");
  if (userId) query.userId = userId;
  if (orderStatus) query.orderStatus = orderStatus;
  if (paymentStatus) query.paymentStatus = paymentStatus;

  if (dateFrom || dateTo) {
    query.createdAt = {};
    if (dateFrom) query.createdAt.$gte = new Date(dateFrom);
    if (dateTo) query.createdAt.$lte = new Date(dateTo);
  }
  if (search) {
    const re = new RegExp(search, "i");
    query.$or = [
      { orderNumber: re },
      { email: re },
      { firstName: re },
      { lastName: re },
    ];
  }
  if (carrier) query["shippingAddress.carrier"] = carrier;

  const [orders, total] = await Promise.all([
    Order.find(query)
      .populate("billingAddressId paymentMethodId")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean(),
    Order.countDocuments(query),
  ]);

  res.json({
    data: {
      orders: orders.map((o: any) => ({
        ...o,
        _id: o._id.toString(),
        userId: o.userId?.toString(),
      })),
      total,
      totalPages: Math.ceil(total / limitNum),
      currentPage: pageNum,
    },
  });
}

/* --------------------------- updateOrderStatus -------------------------- */

export async function updateOrderStatus(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  const body = req.body ?? {};
  const paymentStatus = body.paymentStatus as string | undefined;
  const rawOrderStatus = body.orderStatus;
  const note = body.note ? String(body.note).slice(0, 500) : null;

  if (!orderNumber) throw new ValidationError({ orderNumber: ["required"] });
  if (!paymentStatus && rawOrderStatus === undefined) {
    throw new ValidationError({
      _form: ["At least one status must be provided"],
    });
  }

  const existing: any = await Order.findOne({ orderNumber })
    .select("orderStatus paymentStatus paymentMethod refundStatus")
    .lean();
  if (!existing) throw new AppError(`Order ${orderNumber} not found`, 404);

  const current: OrderLifecycleStatus =
    normalizeOrderStatus(existing.orderStatus) ?? "pending";

  let target: OrderLifecycleStatus | null = null;
  if (rawOrderStatus !== undefined) {
    target = normalizeOrderStatus(rawOrderStatus);
    if (!target) {
      throw new ValidationError({ orderStatus: ["Unknown order status"] });
    }
    if (target === "confirmed" && current !== "confirmed") {
      const effectivePayment = paymentStatus ?? existing.paymentStatus;
      const method = String(existing.paymentMethod ?? "").toLowerCase();
      const isOffline = ["cash", "cod", "cash_on_delivery"].includes(method);
      if (effectivePayment !== "paid" && !isOffline) {
        throw new AppError(
          "Orders are confirmed automatically once payment succeeds. Capture the payment first (or use an offline/cash method).",
          409,
        );
      }
    }

    if (target !== current && !canTransition(current, target)) {
      const allowed = nextStatuses(current);
      throw new AppError(
        `Cannot move order from "${current}" to "${target}". Allowed: ${
          allowed.length ? allowed.join(", ") : "none (terminal status)"
        }.`,
        409,
      );
    }
  }

  const now = new Date();
  const changed = target !== null && target !== current;
  const updates: Record<string, any> = {};

  if (paymentStatus) {
    updates.paymentStatus = paymentStatus;
    if (paymentStatus === "paid" && existing.paymentStatus !== "paid") {
      updates.paidAt = now;
      updates.inventoryStatus = "pending";
    }
    if (paymentStatus === "refunded") {
      updates.refundStatus = "completed";
      updates.refundedAt = now;
    }
  }

  if (target) {
    updates.orderStatus = target;
    if (changed) {
      const timestampField = STATUS_TIMESTAMP_FIELD[target];
      if (timestampField) updates[timestampField] = now;
      if (target === "shipped") {
        updates.shippingStatus = "shipped";
        updates.shippingDate = now;
      }
      if (target === "delivered") {
        updates.shippingStatus = "delivered";
        updates.deliveryDate = now;
      }
    }
  }

  const update: Record<string, any> = { $set: updates };
  const paymentMethodKey = String(existing.paymentMethod ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const isStoreManagedCOD = paymentMethodKey === "cashondelivery";
  if (paymentStatus && !isStoreManagedCOD) {
    update.$set["sellerFulfillments.$[store].payment.status"] = paymentStatus;
    if (paymentStatus === "paid") update.$set["sellerFulfillments.$[store].payment.paidAt"] = now;
  }
  if (changed) {
    update.$push = {
      statusHistory: {
        status: target,
        at: now,
        by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
        note,
      },
    };
  }

  // Guarded by the previous status so two admins cannot skip a step.
  const order = await Order.findOneAndUpdate(
    { orderNumber, orderStatus: existing.orderStatus },
    update,
    {
      new: true,
      runValidators: false,
      ...(paymentStatus && !isStoreManagedCOD
        ? { arrayFilters: [{ "store.payment.method": { $ne: "CashOnDelivery" } }] }
        : {}),
    },
  );
  if (!order) {
    throw new AppError(
      "The order status changed while you were updating it. Refresh and try again.",
      409,
    );
  }

  if (paymentStatus === "paid" && existing.paymentStatus !== "paid") {
    await deductInventoryForOrder(order).catch((err) =>
      console.error("[updateOrderStatus] inventory deduction failed:", err),
    );
    await createInvoiceForOrder(order).catch((err) =>
      console.error("[updateOrderStatus] invoice failed:", err),
    );
    await recordOrderIncome(order).catch((err) =>
      console.error("[updateOrderStatus] income ledger failed:", err),
    );

    void notifyAdminsAboutPaymentSuccess({
      orderNumber: order.orderNumber,
      customerName:
        `${order.firstName ?? ""} ${order.lastName ?? ""}`.trim() ||
        order.email,
      total: Number(order.total) || 0,
    }).catch((err) => {
      console.error("[updateOrderStatus] payment notification failed:", err);
    });
    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: "Payment confirmed",
      message: `Payment for order #${order.orderNumber} was confirmed.`,
      type: "payment",
      data: { paymentStatus: "paid" },
    }).catch((err) => {
      console.error("[updateOrderStatus] customer payment notification failed:", err);
    });

    const refreshed = await Order.findById(order._id)
      .select("inventoryStatus")
      .lean();
    if (refreshed?.inventoryStatus !== "shortage") {
      await confirmOrderAfterPayment(order).catch((err) =>
        console.error("[updateOrderStatus] auto-confirm failed:", err),
      );
    }
  }

  if (changed && (target === "shipped" || target === "delivered")) {
    const shipped = target === "shipped";
    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: shipped ? "Order shipped" : "Order delivered",
      message: shipped
        ? `Order #${order.orderNumber} has shipped.`
        : `Order #${order.orderNumber} was delivered.`,
      type: "order",
      data: { orderStatus: target },
    }).catch((err) => {
      console.error("[updateOrderStatus] customer order notification failed:", err);
    });
  }

  if (changed && target === "cancelled") {
    await releaseOrderReservations(order).catch((err) =>
      console.error("[updateOrderStatus] release reservations failed:", err),
    );
    void notifyAdmins(
      "order",
      `Order #${order.orderNumber} was cancelled`,
    ).catch((err) =>
      console.error("[updateOrderStatus] cancel notification failed:", err),
    );
  }

  if (paymentStatus === "refunded" && existing.paymentStatus !== "refunded") {
    try {
      // One refund row per order; retries/concurrent transitions cannot
      // duplicate the ledger entry.
      await Transaction.findOneAndUpdate(
        { type: "refund", orderId: order._id },
        {
          $setOnInsert: {
            orderId: order._id,
            orderNumber: order.orderNumber,
            userId: order.userId,
            amount: Number(order.refundAmount) || Number(order.total) || 0,
            type: "refund",
            description: `Refund for order #${order.orderNumber}`,
            status: "completed",
            paymentMethod: order.paymentMethod,
            reference: order.paymentReference ?? order.transaction_id ?? null,
            date: new Date(),
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
    } catch (err) {
      console.error("[updateOrderStatus] refund transaction failed:", err);
    }

    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: "Refund processed",
      message: `Your ${Number(order.refundAmount || order.total).toLocaleString("en-US")} CFA refund for order #${order.orderNumber} has been processed.`,
      type: "payment",
      data: {
        orderStatus: order.orderStatus,
        paymentStatus: "refunded",
        refundStatus: "completed",
        refundAmount: Number(order.refundAmount || order.total) || 0,
      },
    }).catch((err) => {
      console.error("[updateOrderStatus] refund notification failed:", err);
    });
  }

  await recordAudit(req, {
    action: "order.status_changed",
    entityType: "order",
    entityId: order.orderNumber,
    summary: `Order ${order.orderNumber} moved to ${order.orderStatus}`,
    metadata: {
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      note: (req.body?.note ?? "").toString().slice(0, 300) || null,
    },
  });

  res.json({ success: true, data: order.toObject() });
}

/* ---------------------------- completePOSOrder -------------------------- */

export async function completePOSOrder(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const { userId, sessionId } = req.body?.identifier ?? {};
  const customer = req.body?.customer ?? {};

  const fallbackAddress = {
    street: customer.street || "Walk-in customer",
    city: customer.city || "N/A",
    region: customer.region || "N/A",
    address: customer.address || "Walk-in customer",
    country: customer.country || "CMR",
  };

  if (!userId && !sessionId) {
    throw new ValidationError({ _form: ["No active POS session found."] });
  }

  const cart: any = await Cart.findOne(
    userId ? { userId } : { sessionId },
  ).lean();
  if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
    throw new AppError("Cart is empty.", 400);
  }

  const orderProducts: any[] = [];
  for (const item of cart.items) {
    const product: any = await Product.findById(item.productId).lean();
    if (!product)
      throw new AppError(
        "One of the products in the cart no longer exists.",
        400,
      );

    const availableQty = getProductQuantity(product);
    if (Number(item.quantity || 0) > availableQty) {
      // FIXED: original used product.title (undefined on Product schema).
      throw new AppError(
        `Insufficient quantity for ${product.name || "selected product"}. Only ${availableQty} available.`,
        409,
      );
    }

    orderProducts.push({
      productId: item.productId,
      name: product.name || "Product",
      quantity: Number(item.quantity || 0),
      price: Number(item.price || 0),
    });
  }

  const order = await Order.create({
    orderNumber: `POS-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    userId: userId
      ? new mongoose.Types.ObjectId(userId)
      : new mongoose.Types.ObjectId(),
    email: customer.email || "pos@local",
    firstName: customer.firstName || "POS",
    lastName: customer.lastName || "Customer",
    products: orderProducts,
    subtotal: Number(cart.subtotal || 0),
    tax: Number(cart.tax || 0),
    shippingCost: Number(cart.shippingCost || 0),
    total: Number(cart.total || 0),
    paymentStatus: "paid",
    paymentMethod: customer.paymentMethod || "cash",
    billingAddress: fallbackAddress,
    shippingAddress: { ...fallbackAddress, carrier: "POS" },
    shippingStatus: "delivered",
    orderStatus: "delivered",
    deliveredAt: new Date(),
    statusHistory: [
      { status: "delivered", at: new Date(), note: "POS sale" },
    ],
    discount: Number(cart.discount || 0),
    notes: customer.notes || `POS sale via ${sessionId || userId || "guest"}`,
  });

  for (const item of orderProducts) {
    if (item.variantId) continue; // POS lines are product-level for now
    await deductOrderItem(item).catch((err) =>
      console.error("[completePOSOrder] stock deduction failed:", err),
    );
  }

  await recordOrderIncome(order).catch((err) =>
    console.error("[completePOSOrder] income ledger failed:", err),
  );

  await Cart.deleteOne({ _id: cart._id });
  res.status(201).json({ success: true, data: order.toObject() });
}

/* ---------------------------- requestReturn ----------------------------- */

export async function requestReturn(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  const reason = String(
    req.body?.reason ?? "Customer requested a return",
  ).trim();

  if (!orderNumber) throw new ValidationError({ orderNumber: ["required"] });

  const order = await Order.findOne({ orderNumber });
  if (!order) throw new AppError("Order not found", 404);

  const current = normalizeOrderStatus(order.orderStatus) ?? "pending";
  if (current !== "delivered") {
    throw new AppError(
      "Only delivered orders can be returned. Delivered → return requested is the only return entry point.",
      409,
    );
  }
  if (order.paymentStatus !== "paid") {
    throw new AppError("Only paid orders can be returned or refunded.", 400);
  }
  if (order.deliveredAt && !isInsideReturnWindow(new Date(order.deliveredAt))) {
    throw new AppError("The 15-business-day return window for this order has closed.", 409);
  }

  const now = new Date();
  for (const group of (order as any).sellerFulfillments ?? []) {
    if (group.status === "delivered") {
      group.returnStatus = "requested";
      group.returnStatusNote = reason;
    }
  }
  const updated = await Order.findOneAndUpdate(
    { orderNumber, orderStatus: order.orderStatus },
    {
      $set: {
        orderStatus: "return_requested",
        returnStatus: "requested",
        returnReason: reason,
        returnRequestedAt: now,
        ...(order.sellerFulfillments?.length
          ? { sellerFulfillments: order.sellerFulfillments }
          : {}),
      },
      $push: {
        statusHistory: {
          status: "return_requested",
          at: now,
          by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
          note: reason,
        },
      },
    },
    { new: true },
  );

  void notifyAdmins(
    "order",
    `Return requested for order #${orderNumber}${reason ? ` — ${reason}` : ""}`,
  ).catch((err) =>
    console.error("[requestReturn] notification failed:", err),
  );

  res.json({ success: true, data: updated?.toObject() });
}

/* -------------------------- resolveReturnRequest ------------------------ */

export async function resolveReturnRequest(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  const action = req.body?.action as "approve" | "reject" | "verify_return";
  const options = req.body?.options ?? {};

  if (!orderNumber) throw new ValidationError({ orderNumber: ["required"] });
  if (!["approve", "reject", "verify_return"].includes(action)) {
    throw new ValidationError({ action: ["Must be approve, reject, or verify_return"] });
  }

  const order = await Order.findOne({ orderNumber });
  if (!order) throw new AppError("Order not found", 404);
  if (action === "verify_return") {
    if (order.returnStatus !== "approved_for_return") {
      throw new AppError("This return has not been approved or has already been verified.", 409);
    }
    if ((order.sellerFulfillments?.filter((group: any) => group.status !== "cancelled").length ?? 0) > 0) {
      throw new AppError("The store must verify receipt of its own returned items.", 409);
    }
    const now = new Date();
    order.returnStatus = "items_verified";
    order.orderStatus = "returned";
    order.returnedAt = now;
    order.refundAmount = Number(order.total) || 0;
    order.refundStatus = "pending";
    order.statusHistory = order.statusHistory ?? [];
    order.statusHistory.push({
      status: "return_items_verified",
      at: now,
      by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
      note: "Items received and verified. Refund is due.",
    });
    for (const item of order.products ?? []) {
      if (item.sellerCancelled || !item.inventoryDeducted) continue;
      await restockOrderItem(item);
      item.inventoryDeducted = false;
    }
    order.markModified("products");
    await order.save();
    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: "Returned items verified",
      message: `The returned items for order #${order.orderNumber} were received and verified. Your refund is now due.`,
      type: "order",
      data: { returnStatus: "items_verified", orderStatus: "returned", refundStatus: "pending", refundAmount: order.refundAmount },
    }).catch((error) => console.error("[resolveReturnRequest] verification notification failed:", error));
    await recordAudit(req, {
      action: "order.return_verified",
      entityType: "order",
      entityId: order.orderNumber,
      summary: `Returned items verified for order ${order.orderNumber}`,
      metadata: { refundAmount: order.refundAmount },
    });
    res.json({ success: true, data: order.toObject() });
    return;
  }
  if (order.orderStatus !== "return_requested") {
    throw new AppError("This order has no pending return request.", 409);
  }

  if (action === "approve") {
    const refundAmount = Number(options?.refundAmount ?? order.total ?? 0);
    const now = new Date();
    for (const group of order.sellerFulfillments ?? []) {
      if (group.returnStatus === "requested") {
        group.returnStatus = "approved_for_return";
        group.returnStatusNote = "Return approved. Refund is due after the store receives and verifies the returned items.";
      }
    }
    const updated = await Order.findOneAndUpdate(
      { orderNumber, orderStatus: order.orderStatus },
      {
        $set: {
          // Approval starts the physical return. It is not proof that goods
          // have reached the store or that money has been refunded.
          orderStatus: "return_requested",
          returnStatus: "approved_for_return",
          refundAmount,
          refundStatus: "pending",
          refundedAt: null,
          returnedAt: null,
          returnReason:
            options?.reason || order.returnReason || "Approved by admin",
          ...(order.sellerFulfillments?.length ? { sellerFulfillments: order.sellerFulfillments } : {}),
        },
        $push: {
          statusHistory: {
            status: "return_approved",
            at: now,
            by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
            note: options?.reason || "Return approved; refund waits for the store to receive and verify the items.",
          },
        },
      },
      { new: true },
    );

    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: "Return approved",
      message: `Your return for order #${order.orderNumber} was approved. The refund will be arranged after the store receives and verifies the returned items.`,
      type: "order",
      data: {
        returnStatus: "approved_for_return",
        orderStatus: "return_requested",
        paymentStatus: order.paymentStatus,
        refundStatus: "pending",
        refundAmount,
      },
    }).catch((err) => {
      console.error("[resolveReturnRequest] approval notification failed:", err);
    });

    await recordAudit(req, {
      action: "order.return_approved",
      entityType: "order",
      entityId: order.orderNumber,
      summary: `Return approved for order ${order.orderNumber}`,
      metadata: { refundAmount },
    });

    res.json({ success: true, data: updated?.toObject() });
    return;
  }

  const now = new Date();
  for (const group of order.sellerFulfillments ?? []) {
    if (group.returnStatus === "requested") {
      group.returnStatus = "rejected";
      group.returnStatusNote = String(options?.reason ?? "Return request rejected by admin").slice(0, 1000);
    }
  }
  const updated = await Order.findOneAndUpdate(
    { orderNumber, orderStatus: order.orderStatus },
    {
      $set: {
        orderStatus: "delivered",
        returnStatus: "rejected",
        returnReason:
          options?.reason || order.returnReason || "Return rejected by admin",
        ...(order.sellerFulfillments?.length
          ? { sellerFulfillments: order.sellerFulfillments }
          : {}),
      },
      $push: {
        statusHistory: {
          status: "delivered",
          at: now,
          by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
          note: "Return request rejected",
        },
      },
    },
    { new: true },
  );

  void notifyCustomerAboutOrderUpdate({
    userId: order.userId,
    orderNumber: order.orderNumber,
    title: "Return request declined",
    message: `Your return request for order #${order.orderNumber} was declined.`,
    type: "order",
    data: { returnStatus: "rejected", orderStatus: "delivered" },
  }).catch((err) => {
    console.error("[resolveReturnRequest] rejection notification failed:", err);
  });

  res.json({ success: true, data: updated?.toObject() });
}

/* ----------------------- createOrUpdateOrder ---------------------------- */

export async function createOrUpdateOrder(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const payment_ref = param(req, "paymentRef");
  const data = req.body ?? {};

  if (!payment_ref || !data) {
    throw new ValidationError({ _form: ["Missing payment_ref or data"] });
  }

  const {
    tax = 0,
    shippingCost = 0,
    paymentStatus = "pending",
    shippingStatus = "pending",
    orderStatus = "pending",
    discount = 0,
    shippingAddress,
    billingAddress,
    billingAddressId,
    paymentMethodId,
    ...rest
  } = data;

  // Any caller-supplied status is normalised to the lifecycle vocabulary.
  const normalizedStatus = normalizeOrderStatus(orderStatus) ?? "pending";

  const payload: Record<string, any> = {
    ...rest,
    orderNumber: payment_ref,
    tax,
    shippingCost,
    paymentStatus,
    shippingStatus,
    orderStatus: normalizedStatus,
    discount,
    shippingAddress: {
      street: shippingAddress?.street || "",
      region: shippingAddress?.region || "",
      city: shippingAddress?.city || "",
      address: shippingAddress?.address || "",
      carrier: shippingAddress?.carrier || "Novaorizon",
      country: shippingAddress?.country || "",
    },
    billingAddress: {
      street: billingAddress?.street || "",
      city: billingAddress?.city || "",
      region: billingAddress?.region || "",
      address: billingAddress?.address || "",
      country: billingAddress?.country || "",
    },
    billingAddressId: billingAddressId || null,
    paymentMethodId: paymentMethodId || null,
  };

  const savedOrder = await Order.findOneAndUpdate(
    { orderNumber: payment_ref },
    {
      $set: payload,
      $setOnInsert: {
        statusHistory: [{ status: normalizedStatus, at: new Date() }],
      },
    },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );

  res.json({ success: true, data: savedOrder });
}

/* ------------------------------- deleteOrder ---------------------------- */

export async function deleteOrder(req: Request, res: Response): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  if (!orderNumber) throw new ValidationError({ orderNumber: ["required"] });

  const pendingOrder = await Order.findOne({ orderNumber })
    .select("products inventoryDeducted")
    .lean();
  if (pendingOrder && !pendingOrder.inventoryDeducted) {
    await releaseOrderReservations(pendingOrder).catch((err) =>
      console.error("[deleteOrder] release reservations failed:", err),
    );
  }

  const deleted = await Order.findOneAndDelete({ orderNumber });
  if (!deleted) throw new AppError("Order not found", 404);
  res.json({ success: true });
}

/* -------------------------- generateTrackingNumber ---------------------- */

export async function generateTrackingNumber(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  let tracking = cleanText(req.body?.trackingNumber, 120);
  if (!tracking) {
    tracking = await generateUniqueTrackingNumber();
  } else if (!(await Shipping.exists({ trackingNumber: tracking }))) {
    // Preserve the legacy behaviour: the caller may pass a prefix that gets a
    // random suffix appended.
    tracking = `${tracking}${randomTrackingChars(10)}`;
  }

  const orderNumber = cleanText(req.body?.orderNumber, 80);
  if (orderNumber) {
    const order: any = await Order.findOne({ orderNumber });
    if (!order) throw new AppError(`Order ${orderNumber} not found`, 404);
    const shipping = await upsertOrderShipment(order, { trackingNumber: tracking });
    tracking = String(shipping.trackingNumber ?? tracking);
  }

  res.json({ success: true, data: { trackingNumber: tracking } });
}

/* --------------------------- createOrderShipment ------------------------ */

/** POST /api/orders/:orderNumber/shipment — create/update the order shipment. */
export async function createOrderShipment(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  if (!orderNumber) throw new ValidationError({ orderNumber: ["required"] });

  const order: any = await Order.findOne({ orderNumber });
  if (!order) throw new AppError(`Order ${orderNumber} not found`, 404);

  const shipping = await upsertOrderShipment(order, req.body ?? {});
  res.status(201).json({ success: true, data: shipping.toObject() });
}
