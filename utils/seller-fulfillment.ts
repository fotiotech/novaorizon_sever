import Order from "../models/Order.js";
import { connection } from "../config/db.js";
import { notifyCustomerAboutOrderUpdate } from "./notification.service.js";
import { releaseOrderItem } from "./inventory.js";
import { sellerPayoutEligibleAt } from "./return-window.js";

export function sellerConfirmationTimeoutMs(): number {
  const configuredHours = Number(process.env.SELLER_CONFIRMATION_TIMEOUT_HOURS ?? 24);
  const hours = Number.isFinite(configuredHours)
    ? Math.min(168, Math.max(1, configuredHours))
    : 24;
  return hours * 60 * 60 * 1000;
}

export function refreshSellerOrderTotals(
  order: any,
  at: Date,
  note = "Order status updated after a seller fulfillment change.",
): void {
  const groups: any[] = order.sellerFulfillments ?? [];
  const active = groups.filter((group) => !group.legacyReadOnly && group.status !== "cancelled");
  if (active.length === 0 && groups.some((group) => group.legacyReadOnly)) return;
  if (active.length === 0) {
    if (String(order.orderStatus) !== "cancelled") {
      order.statusHistory = order.statusHistory ?? [];
      order.statusHistory.push({
        status: "cancelled",
        at,
        note,
      });
    }
    order.orderStatus = "cancelled";
    order.paymentStatus = "cancelled";
    order.subtotal = 0;
    order.shippingCost = 0;
    order.discount = 0;
    order.total = 0;
    order.cancelledAt = at;
    order.cancellationReason = "All seller deliveries were cancelled.";
    order.shippingStatus = "pending";
    return;
  }

  order.subtotal = active.reduce((sum, group) => sum + (Number(group.subtotal) || 0), 0);
  order.shippingCost = active.reduce((sum, group) => sum + (Number(group.deliveryFee) || 0), 0);
  order.total = active.reduce((sum, group) => sum + (Number(group.codAmount) || 0), 0);
  order.discount = Math.max(0, order.subtotal + order.shippingCost - order.total);

  const collected = active.filter((group) => group.codStatus === "collected").length;
  if (collected === active.length) order.paymentStatus = "paid";
  else if (collected > 0) order.paymentStatus = "partially_paid";
  else order.paymentStatus = "cod_pending";

  const previousStatus = String(order.orderStatus);
  const nextStatus = active.every((group) => group.status === "delivered")
    ? "delivered"
    : active.some((group) => ["out_for_delivery", "delivered"].includes(group.status))
      ? "shipped"
      : active.some((group) => ["preparing", "ready_for_pickup", "delivery_failed"].includes(group.status))
        ? "processing"
        : active.some((group) => group.status === "accepted")
          ? "confirmed"
          : "pending";
  if (nextStatus === previousStatus) return;
  order.orderStatus = nextStatus;
  if (nextStatus === "confirmed") order.confirmedAt = at;
  if (nextStatus === "processing") order.processingAt = at;
  if (nextStatus === "shipped") {
    order.shippedAt = at;
    order.shippingStatus = "shipped";
  } else if (["pending", "confirmed", "processing"].includes(nextStatus)) {
    order.shippingStatus = "pending";
  } else if (nextStatus === "delivered") {
    order.deliveredAt = at;
    order.shippingStatus = "delivered";
    for (const group of active) {
      if (group.payment?.provider === "monetbil") {
        group.payment.payout = group.payment.payout ?? { status: "not_configured", payoutId: null };
        group.payment.payout.eligibleAt = sellerPayoutEligibleAt(at);
      }
    }
  }
  order.statusHistory = order.statusHistory ?? [];
  order.statusHistory.push({
    status: nextStatus,
    at,
    note,
  });
}

/**
 * Expires unconfirmed seller fulfillments. The conditional array update is
 * the claim: concurrent app instances can release a reservation only once.
 */
export async function expireUnconfirmedSellerFulfillments(now = new Date()): Promise<number> {
  await connection();
  const timeoutMs = sellerConfirmationTimeoutMs();
  const nowCutoff = new Date(now.getTime() - timeoutMs);
  const orders: any[] = await Order.find({
    sellerFulfillments: {
      $elemMatch: {
        legacyReadOnly: { $ne: true },
        "payment.method": "CashOnDelivery",
        status: "awaiting_seller_confirmation",
        $or: [
          { confirmationDeadline: { $lte: now } },
          { confirmationDeadline: { $exists: false }, createdAt: { $lte: nowCutoff } },
          { confirmationDeadline: null, createdAt: { $lte: nowCutoff } },
        ],
      },
    },
  })
    .limit(300)
    .exec();
  let expiredCount = 0;

  for (const candidate of orders) {
    let changed = false;
    const expiredItemIndexes = new Set<number>();
    for (const group of candidate.sellerFulfillments ?? []) {
      if (group.legacyReadOnly) continue;
      if (String(group.payment?.method ?? candidate.paymentMethod).toLowerCase().replace(/[^a-z]/g, "") !== "cashondelivery") continue;
      if (group.status !== "awaiting_seller_confirmation") continue;
      const createdAt = group.createdAt ?? candidate.createdAt;
      const deadline = group.confirmationDeadline ?? new Date(new Date(createdAt).getTime() + timeoutMs);
      if (new Date(deadline).getTime() > now.getTime()) continue;

      const note = `Seller did not confirm within ${Math.round(timeoutMs / 3_600_000)} hours; this delivery was cancelled automatically.`;
      const result = await Order.updateOne(
        {
          _id: candidate._id,
          sellerFulfillments: {
            $elemMatch: { _id: group._id, status: "awaiting_seller_confirmation" },
          },
        },
        {
          $set: {
            "sellerFulfillments.$.status": "cancelled",
            "sellerFulfillments.$.codStatus": "not_collected",
            "sellerFulfillments.$.payment.status": "cancelled",
            "sellerFulfillments.$.payment.payout.status": "not_applicable",
            "sellerFulfillments.$.statusNote": note,
          },
          $push: {
            statusHistory: {
              status: "seller_fulfillment_cancelled",
              at: now,
              note,
            },
          },
        },
      );
      if (!result.modifiedCount) continue;

      changed = true;
      expiredCount += 1;
      for (const index of group.itemIndexes ?? []) expiredItemIndexes.add(Number(index));
    }
    if (!changed) continue;

    const order: any = await Order.findById(candidate._id);
    if (!order) continue;
    for (const index of expiredItemIndexes) {
      const item = order.products?.[index];
      if (!item) continue;
      item.sellerCancelled = true;
      await releaseOrderItem(item);
    }
    refreshSellerOrderTotals(order, now, "All seller deliveries were cancelled after confirmation expired.");
    await order.save();
    void notifyCustomerAboutOrderUpdate({
      userId: order.userId,
      orderNumber: order.orderNumber,
      title: "Store could not confirm your order",
      message: order.orderStatus === "cancelled"
        ? `Order #${order.orderNumber} was cancelled because no store confirmed it within the response window.`
        : `A store could not confirm its items in order #${order.orderNumber}. The remaining store deliveries will continue.`,
      type: "order",
      data: { orderStatus: order.orderStatus, paymentStatus: order.paymentStatus },
    }).catch((error) => console.error("[seller-fulfillment] timeout notification failed:", error));
  }

  return expiredCount;
}
