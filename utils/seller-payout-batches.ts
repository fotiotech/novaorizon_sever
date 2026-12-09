import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/Order.js";
import Seller from "../models/Seller.js";
import SellerPayoutBatch from "../models/SellerPayoutBatch.js";
import { connection } from "../config/db.js";
import { AppError } from "../middleware/error.middleware.js";
import { isMonetbilDisbursementConfigured, requestMonetbilDisbursement } from "./monetbil.js";
import { sellerPayoutEligibleAt } from "./return-window.js";

const TIME_ZONE = "Africa/Douala";

function partsInDouala(now: Date): { year: number; month: number; day: number; hour: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);
  const read = (type: string) => parts.find((part) => part.type === type)?.value ?? "0";
  const weekdayByName: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: Number(read("hour")),
    weekday: weekdayByName[read("weekday")] ?? 0,
  };
}

function currentBatchPeriod(now: Date): { key: string; start: Date; scheduledAt: Date; due: boolean } {
  const local = partsInDouala(now);
  const monday = new Date(Date.UTC(local.year, local.month - 1, local.day));
  monday.setUTCDate(monday.getUTCDate() - ((local.weekday + 6) % 7));
  const key = `${monday.getUTCFullYear()}-${String(monday.getUTCMonth() + 1).padStart(2, "0")}-${String(monday.getUTCDate()).padStart(2, "0")}`;
  // Africa/Douala is UTC+1: the configured weekly run is Monday 09:00 local.
  const scheduledAt = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate(), 8));
  const start = new Date(Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate(), -1));
  return { key, start, scheduledAt, due: now.getTime() >= scheduledAt.getTime() };
}

function eligibleReturnStatus(value: unknown): boolean {
  return value === "not_requested" || value === "rejected" || value == null;
}

async function updateBatchAllocations(batch: any, status: "processing" | "paid" | "failed" | "unknown"): Promise<void> {
  for (const allocation of batch.allocations ?? []) {
    const order: any = await Order.findById(allocation.orderId);
    const group: any = order?.sellerFulfillments?.find((entry: any) =>
      String(entry._id) === String(allocation.fulfillmentId),
    );
    if (!group?.payment?.payout || String(group.payment.payout.batchId) !== String(batch._id)) continue;
    if (["paid", "failed"].includes(String(group.payment.payout.status)) && status === "processing") continue;
    group.payment.payout.status = status;
    order.markModified("sellerFulfillments");
    await order.save();
  }
}

export async function dispatchSellerPayoutBatch(batchId: string): Promise<void> {
  if (!isMonetbilDisbursementConfigured()) return;
  const startedAt = new Date();
  const batch: any = await SellerPayoutBatch.findOneAndUpdate(
    { _id: batchId, status: "queued" },
    { $set: { status: "initiating", initiatedAt: startedAt, providerMessage: null } },
    { new: true },
  );
  if (!batch) return;

  const retained: any[] = [];
  for (const allocation of batch.allocations ?? []) {
    const claimed = await Order.updateOne(
      {
        _id: allocation.orderId,
        orderStatus: { $in: ["delivered", "return_requested"] },
        sellerFulfillments: {
          $elemMatch: {
            _id: allocation.fulfillmentId,
            sellerId: batch.sellerId,
            status: "delivered",
            legacyReadOnly: { $ne: true },
            returnStatus: { $in: ["not_requested", "rejected"] },
            "payment.status": "paid",
            "payment.provider": "monetbil",
            "payment.payout.status": { $in: ["queued", "not_configured", "failed"] },
            "payment.payout.batchId": { $in: [null, batch._id] },
            "payment.payout.eligibleAt": { $lte: startedAt },
          },
        },
      },
      {
        $set: {
          "sellerFulfillments.$.payment.payout.status": "processing",
          "sellerFulfillments.$.payment.payout.batchId": batch._id,
        },
      },
    );
    if (claimed.modifiedCount) retained.push(allocation);
  }

  const amount = retained.reduce((sum, allocation) => sum + Number(allocation.amount || 0), 0);
  if (!retained.length || amount < 1) {
    await SellerPayoutBatch.updateOne(
      { _id: batch._id, status: "initiating" },
      { $set: { status: "cancelled", allocations: [], amount: 0, providerMessage: "No allocations remained eligible when the weekly payout was submitted.", completedAt: new Date() } },
    );
    return;
  }

  await SellerPayoutBatch.updateOne(
    { _id: batch._id, status: "initiating" },
    { $set: { allocations: retained, amount } },
  );

  let result;
  try {
    result = await requestMonetbilDisbursement({
      processingNumber: batch.processingNumber,
      phone: batch.destination.phone,
      operator: batch.destination.operator,
      amount,
    });
  } catch (error: any) {
    const status = error instanceof AppError ? "failed" : "unknown";
    const failed: any = await SellerPayoutBatch.findOneAndUpdate(
      { _id: batch._id, status: { $in: ["initiating", "processing"] } },
      {
        $set: {
          status,
          providerMessage: error?.message ? String(error.message).slice(0, 500) : "Payout result is unknown.",
          completedAt: status === "failed" ? new Date() : null,
        },
      },
      { new: true },
    ) ?? await SellerPayoutBatch.findById(batch._id);
    if (failed) await updateBatchAllocations(failed, status);
    if (!(error instanceof AppError)) console.error("[seller-payout-batch] provider response is unknown:", error);
    return;
  }

  const stored: any = await SellerPayoutBatch.findOneAndUpdate(
    { _id: batch._id, status: { $in: ["initiating", "processing"] } },
    {
      $set: {
        status: result.status,
        providerTransactionId: result.transactionId,
        operatorTransactionId: result.operatorTransactionId,
        providerMessage: result.message,
        completedAt: result.status === "processing" ? null : new Date(),
      },
    },
    { new: true },
  ) ?? await SellerPayoutBatch.findById(batch._id);
  if (stored && ["processing", "paid", "failed", "unknown"].includes(String(stored.status))) {
    await updateBatchAllocations(stored, stored.status as "processing" | "paid" | "failed" | "unknown");
  }
}

async function createCurrentWeekBatches(now: Date): Promise<void> {
  const period = currentBatchPeriod(now);
  if (!period.due) return;
  const missingEligibilityDates: any[] = await Order.find({
    orderStatus: { $in: ["delivered", "return_requested"] },
    sellerFulfillments: {
      $elemMatch: {
        status: "delivered",
        legacyReadOnly: { $ne: true },
        "payment.status": "paid",
        "payment.provider": "monetbil",
        "payment.payout.eligibleAt": { $in: [null] },
      },
    },
  }).limit(500).lean();
  for (const order of missingEligibilityDates) {
    for (const group of order.sellerFulfillments ?? []) {
      if (group.status !== "delivered" || group.legacyReadOnly || group.payment?.status !== "paid" || group.payment?.provider !== "monetbil") continue;
      if (group.payment?.payout?.eligibleAt) continue;
      const deliveredAt = new Date(order.deliveredAt ?? group.deliveredAt ?? group.updatedAt ?? order.updatedAt ?? order.createdAt);
      if (!Number.isFinite(deliveredAt.getTime())) continue;
      await Order.updateOne(
        {
          _id: order._id,
          sellerFulfillments: {
            $elemMatch: {
              _id: group._id,
              "payment.provider": "monetbil",
              "payment.payout.eligibleAt": { $in: [null] },
            },
          },
        },
        { $set: { "sellerFulfillments.$.payment.payout.eligibleAt": sellerPayoutEligibleAt(deliveredAt) } },
      );
    }
  }

  const candidates = Order.find({
    orderStatus: { $in: ["delivered", "return_requested"] },
    sellerFulfillments: {
      $elemMatch: {
        status: "delivered",
        legacyReadOnly: { $ne: true },
        "payment.status": "paid",
        "payment.provider": "monetbil",
        "payment.payout.status": { $in: ["not_configured", "failed"] },
        "payment.payout.eligibleAt": { $lte: now },
      },
    },
  }).lean().cursor();

  const bySeller = new Map<string, { sellerId: mongoose.Types.ObjectId; allocations: any[] }>();
  for await (const order of candidates) {
    for (const group of order.sellerFulfillments ?? []) {
      if (group.status !== "delivered" || group.legacyReadOnly || group.payment?.status !== "paid") continue;
      if (group.payment?.provider !== "monetbil" || !["not_configured", "failed"].includes(String(group.payment?.payout?.status ?? "not_configured"))) continue;
      if (!eligibleReturnStatus(group.returnStatus)) continue;
      const eligibleAt = group.payment?.payout?.eligibleAt ? new Date(group.payment.payout.eligibleAt) : null;
      if (!eligibleAt || eligibleAt.getTime() > now.getTime()) continue;
      const amount = Math.round(Number(group.payment.amount));
      if (!Number.isSafeInteger(amount) || amount < 1) continue;
      const key = String(group.sellerId);
      const record = bySeller.get(key) ?? { sellerId: group.sellerId, allocations: [] };
      record.allocations.push({
        orderId: order._id,
        orderNumber: order.orderNumber,
        fulfillmentId: group._id,
        amount,
      });
      bySeller.set(key, record);
    }
  }

  for (const { sellerId, allocations } of bySeller.values()) {
    if (!allocations.length || await SellerPayoutBatch.exists({ sellerId, periodKey: period.key })) continue;
    const seller: any = await Seller.findById(sellerId).select("payoutDetails").lean();
    const details = seller?.payoutDetails;
    if (!details?.beneficiaryName || !details?.phone || !details?.operator) continue;
    const amount = allocations.reduce((sum, allocation) => sum + allocation.amount, 0);
    const processingNumber = `NVB-${period.key.replaceAll("-", "")}-${randomBytes(5).toString("hex").toUpperCase()}`;
    try {
      const batch: any = await SellerPayoutBatch.create({
        sellerId,
        periodKey: period.key,
        periodStart: period.start,
        scheduledAt: period.scheduledAt,
        allocations,
        amount,
        currency: "XAF",
        provider: "monetbil",
        status: "queued",
        processingNumber,
        destination: {
          beneficiaryName: details.beneficiaryName,
          phone: details.phone,
          operator: details.operator,
        },
      });
      for (const allocation of allocations) {
        await Order.updateOne(
          {
            _id: allocation.orderId,
            sellerFulfillments: {
              $elemMatch: {
                _id: allocation.fulfillmentId,
                sellerId,
                "payment.payout.status": { $in: ["not_configured", "failed"] },
              },
            },
          },
          {
            $set: {
              "sellerFulfillments.$.payment.payout.status": "queued",
              "sellerFulfillments.$.payment.payout.batchId": batch._id,
            },
          },
        );
      }
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
    }
  }
}

export async function runScheduledSellerPayoutBatches(now = new Date()): Promise<void> {
  await connection();
  await createCurrentWeekBatches(now);

  const staleInitiating = await SellerPayoutBatch.find({
    status: "initiating",
    initiatedAt: { $lte: new Date(now.getTime() - 2 * 60 * 1000) },
  }).limit(100);
  for (const batch of staleInitiating) {
    batch.status = "unknown";
    batch.providerMessage = "The process ended before the provider response was recorded. Check Monetbil before changing this status.";
    await batch.save();
    await updateBatchAllocations(batch, "unknown");
  }

  if (!isMonetbilDisbursementConfigured()) return;
  const queued = await SellerPayoutBatch.find({ status: "queued" }).sort({ scheduledAt: 1 }).limit(20).select("_id").lean();
  for (const batch of queued) await dispatchSellerPayoutBatch(String(batch._id));
}

export async function updateBatchStatus(batch: any, status: "processing" | "paid" | "failed" | "unknown"): Promise<void> {
  await updateBatchAllocations(batch, status);
}

export function batchScheduleDescription(): string {
  return "Weekly on Monday at 09:00 Africa/Douala; orders are held through the 15-business-day return window.";
}
