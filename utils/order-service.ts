import { randomBytes } from "node:crypto";
import Order from "../models/Order.js";
import { deductOrderItem } from "./inventory.js";
import {
  notifyAdminsAboutPaymentSuccess,
  notifyCustomerAboutOrderUpdate,
} from "./notification.service.js";
import Invoice from "../models/Invoice.js";
import PromotionUsage from "../models/PromotionUsage.js";
import Transaction from "../models/Transaction.js";
import { trackEvent } from "./event.service.js";

export interface PaymentConfirmation {
  gateway: string;
  transactionId: string;
  amount?: number;
  currency?: string;
}

/**
 * Writes the single income ledger row for a paid order. Idempotent per order so
 * webhook retries, admin mark-paid and COD collection cannot double-count
 * revenue.
 */
export async function recordOrderIncome(order: any): Promise<void> {
  if (!order?._id) return;
  const amount = Number(order.total);
  if (!Number.isFinite(amount) || amount <= 0) return;

  const paidAt = order.paidAt ? new Date(order.paidAt) : new Date();
  await Transaction.findOneAndUpdate(
    { type: "income", orderId: order._id },
    {
      $setOnInsert: {
        type: "income",
        status: "completed",
        amount,
        orderId: order._id,
        orderNumber: order.orderNumber ?? null,
        userId: order.userId ?? null,
        description: `Payment for order #${order.orderNumber ?? order._id}`,
        paymentMethod: String(order.paymentMethod ?? ""),
        reference:
          order.paymentReference ?? order.transaction_id ?? null,
        date: Number.isFinite(paidAt.getTime()) ? paidAt : new Date(),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

/**
 * Atomically transitions a pending order to paid, then performs the
 * fulfillment side effects. Safe to call more than once (webhook retries).
 */
export async function markOrderPaid(
  orderNumber: string,
  payment: PaymentConfirmation,
): Promise<
  | { ok: true; alreadyPaid: boolean; orderNumber: string }
  | { ok: false; error: string }
> {
  const order = await Order.findOne({ orderNumber });
  if (!order) return { ok: false, error: "Order not found" };

  if (order.paymentStatus === "paid") {
    // A previous confirmation may have marked the order paid before
    // fulfillment completed (e.g. a transient DB error). Retry the
    // side effects once, without deducting stock twice.
    await recordOrderIncome(order).catch((err) => {
      console.error("[markOrderPaid] income ledger retry failed:", err);
    });
    if (!order.inventoryDeducted && order.inventoryStatus === "pending") {
      await fulfillOrder(order).catch((err) => {
        console.error("[markOrderPaid] retry fulfillment failed:", err);
      });
    }
    return { ok: true, alreadyPaid: true, orderNumber };
  }

  if (order.paymentStatus === "refunded" || order.paymentStatus === "cancelled") {
    return { ok: false, error: `Order is ${order.paymentStatus}` };
  }

  if (payment.currency && payment.currency.toUpperCase() !== "XAF") {
    return { ok: false, error: "Unexpected currency" };
  }
  if (
    typeof payment.amount === "number" &&
    Number.isFinite(payment.amount) &&
    Math.abs(payment.amount - Number(order.total)) > 1
  ) {
    return { ok: false, error: "Payment amount does not match the order total" };
  }

  const updated = await Order.updateOne(
    { _id: order._id, paymentStatus: { $ne: "paid" } },
    {
      $set: {
        paymentStatus: "paid",
        paidAt: new Date(),
        transaction_id: payment.transactionId,
        paymentGateway: payment.gateway,
        paymentReference: payment.transactionId,
        "sellerFulfillments.$[store].payment.status": "paid",
        "sellerFulfillments.$[store].payment.provider": payment.gateway,
        "sellerFulfillments.$[store].payment.providerReference": payment.transactionId,
        "sellerFulfillments.$[store].payment.paidAt": new Date(),
      },
    },
    {
      arrayFilters: [{ "store.payment.method": { $ne: "CashOnDelivery" } }],
    },
  );

  if (updated.modifiedCount === 0) {
    const current = await Order.findById(order._id).select("paymentStatus").lean();
    if (current?.paymentStatus === "paid") {
      return { ok: true, alreadyPaid: true, orderNumber };
    }
    return { ok: false, error: "Order could not be marked paid" };
  }

  const paidOrder = await Order.findById(order._id);
  if (!paidOrder) return { ok: false, error: "Order not found" };

  // Revenue ledger row: one income transaction per paid order.
  await recordOrderIncome(paidOrder).catch((err) => {
    console.error("[markOrderPaid] income ledger failed:", err);
  });

  void notifyAdminsAboutPaymentSuccess({
    orderNumber: paidOrder.orderNumber,
    customerName:
      `${paidOrder.firstName ?? ""} ${paidOrder.lastName ?? ""}`.trim() ||
      paidOrder.email,
    total: Number(paidOrder.total) || 0,
    transactionId: payment.transactionId,
  }).catch((err) => {
    console.error("[markOrderPaid] notification failed:", err);
  });
  void notifyCustomerAboutOrderUpdate({
    userId: paidOrder.userId,
    orderNumber: paidOrder.orderNumber,
    title: "Payment confirmed",
    message: `Payment for order #${paidOrder.orderNumber} was confirmed.`,
    type: "payment",
    data: { paymentStatus: "paid" },
  }).catch((err) => {
    console.error("[markOrderPaid] customer notification failed:", err);
  });

  try {
    await fulfillOrder(paidOrder);
  } catch (err) {
    // Payment is captured; keep the order paid and leave inventoryStatus
    // as "pending" so a retry/cron can complete fulfillment.
    console.error("[markOrderPaid] fulfillment failed:", err);
  }

  // Record purchase events + product stats once per order item.
  void Promise.all(
    (paidOrder.products ?? []).map((item: any, index: number) =>
      item?.productId
        ? trackEvent({
            userId: String(paidOrder.userId ?? paidOrder.email ?? "guest"),
            itemId: String(item.productId),
            eventType: "purchase",
            metadata: {
              orderNumber: paidOrder.orderNumber,
              quantity: Number(item.quantity) || 1,
              total: (Number(item.price) || 0) * (Number(item.quantity) || 1),
            },
            idempotencyKey: `purchase:${paidOrder.orderNumber}:${item.productId}:${index}`,
          })
        : Promise.resolve(),
    ),
  ).catch((err) => {
    console.error("[markOrderPaid] purchase event tracking failed:", err);
  });

  return { ok: true, alreadyPaid: false, orderNumber };
}

/**
 * Moves a pending order to `confirmed` once payment has been captured and
 * stock committed. Idempotent: only touches orders still in `pending`.
 */
export async function confirmOrderAfterPayment(
  order: any,
  note = "Payment captured",
): Promise<void> {
  if (!order?._id) return;
  const now = new Date();
  await Order.updateOne(
    { _id: order._id, orderStatus: "pending" },
    {
      $set: { orderStatus: "confirmed", confirmedAt: now },
      $push: {
        statusHistory: {
          status: "confirmed",
          at: now,
          by: null,
          note,
        },
      },
    },
  );
}

export async function markOrderFailed(
  orderNumber: string,
  reason: string,
): Promise<{ ok: boolean }> {
  await Order.updateOne(
    { orderNumber, paymentStatus: { $nin: ["paid", "refunded"] } },
    {
      $set: {
        paymentStatus: "failed",
        notes: reason.slice(0, 500),
        "sellerFulfillments.$[store].payment.status": "failed",
      },
    },
    { arrayFilters: [{ "store.payment.method": { $ne: "CashOnDelivery" } }] },
  );
  return { ok: true };
}

async function fulfillOrder(order: any): Promise<void> {
  // Claim fulfillment atomically so two concurrent webhooks cannot
  // deduct the same stock twice.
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
        orderStatus: "processing",
      },
    },
  );

  // Payment captured and stock committed → the order is confirmed by the
  // system, not by an admin. Shortage keeps it pending for manual review.
  if (!shortage) {
    await confirmOrderAfterPayment(order).catch((err) => {
      console.error("[fulfillOrder] auto-confirm failed:", err);
    });
  }

  await createInvoice(order).catch((err) => {
    console.error("[fulfillOrder] invoice failed:", err?.message ?? err);
  });

  await recordPromotionUsage(order).catch((err) => {
    console.error("[fulfillOrder] promotion usage failed:", err?.message ?? err);
  });
}

async function createInvoice(order: any): Promise<void> {
  const existing = await Invoice.findOne({ orderNumber: order.orderNumber })
    .select("_id")
    .lean();
  if (existing) return;

  const year = new Date().getFullYear();
  const invoiceNumber = `INV-${year}-${randomBytes(4).toString("hex").toUpperCase()}`;

  try {
    await Invoice.findOneAndUpdate(
      { orderNumber: order.orderNumber },
      {
        $setOnInsert: {
          invoiceNumber,
          orderNumber: order.orderNumber,
          orderId: order._id,
          userId: order.userId ?? null,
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
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (err: any) {
    // A concurrent confirmation may have won the unique orderNumber race.
    if (err?.code !== 11000) throw err;
  }
}

async function recordPromotionUsage(order: any): Promise<void> {
  const applied = Array.isArray(order.appliedPromotions)
    ? order.appliedPromotions
    : [];
  if (applied.length === 0) return;

  for (const promotion of applied) {
    await PromotionUsage.updateOne(
      {
        promotionId: promotion.promotionId,
        orderId: order._id,
      },
      {
        $setOnInsert: {
          promotionId: promotion.promotionId,
          orderId: order._id,
          customerId: order.userId ?? null,
          discountAmount: Math.max(0, Number(promotion.discount) || 0),
          code: promotion.code,
        },
      },
      { upsert: true },
    );
  }
}
