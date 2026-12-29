import { randomBytes, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import type { Request, Response } from "express";
import Store, { type StorePayoutOperator } from "../models/Store.js";
import SellerPayout from "../models/SellerPayout.js";
import SellerPayoutBatch from "../models/SellerPayoutBatch.js";
import Order from "../models/Order.js";
import { connection } from "../config/db.js";
import { env } from "../config/env.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import {
  isMonetbilDisbursementConfigured,
  normalizeMonetbilPayoutCallback,
  requestMonetbilDisbursement,
} from "../utils/monetbil.js";
import { batchScheduleDescription, updateBatchStatus } from "../utils/seller-payout-batches.js";

const payoutOperators = new Set<StorePayoutOperator>([
  "CM_MTNMOBILEMONEY",
  "CM_ORANGEMONEY",
  "CM_EUMM",
]);

function normalizedPhone(value: unknown): string | null {
  let digits = String(value ?? "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 9) digits = `237${digits}`;
  return /^237[0-9]{9}$/.test(digits) ? digits : null;
}

function validToken(supplied: unknown): boolean {
  const expected = env.monetbilPayoutNotifyToken;
  if (!expected) return false;
  const left = Buffer.from(String(supplied ?? ""));
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function updatePayoutFulfillment(
  payout: any,
  status: "processing" | "paid" | "failed" | "unknown",
  payoutId: mongoose.Types.ObjectId,
): Promise<void> {
  const order: any = await Order.findById(payout.orderId);
  const group: any = order?.sellerFulfillments?.find(
    (entry: any) => String(entry._id) === String(payout.fulfillmentId),
  );
  if (!group) return;
  // A late queued response must not move a completed callback backwards.
  if (["paid", "failed"].includes(String(group.payment?.payout?.status)) && status === "processing") return;
  group.payment = group.payment ?? {
    method: order.paymentMethod,
    status: order.paymentStatus,
    amount: payout.amount,
    currency: "XAF",
    payout: { status: "not_configured", payoutId: null },
  };
  group.payment.payout = { status, payoutId };
  order.markModified("sellerFulfillments");
  await order.save();
}

export async function getMySellerPayoutDetails(req: Request, res: Response): Promise<void> {
  await connection();
  const seller: any = await Store.findById(req.seller!.id)
    .select("businessName legalName payoutDetails")
    .lean();
  if (!seller) throw new AppError("Store not found.", 404);
  res.json({
    data: {
      businessName: seller.businessName,
      legalName: seller.legalName,
      payoutDetails: seller.payoutDetails ?? null,
      monetbilEnabled: isMonetbilDisbursementConfigured(),
      payoutSchedule: batchScheduleDescription(),
    },
  });
}

export async function updateMySellerPayoutDetails(req: Request, res: Response): Promise<void> {
  await connection();
  const beneficiaryName = String(req.body?.beneficiaryName ?? "").trim().slice(0, 160);
  const phone = normalizedPhone(req.body?.phone);
  const operator = String(req.body?.operator ?? "") as StorePayoutOperator;
  const errors: Record<string, string[] | undefined> = {
    beneficiaryName: beneficiaryName ? undefined : ["Account holder name is required."],
    phone: phone ? undefined : ["Enter a Cameroon Mobile Money number, with or without the +237 prefix."],
    operator: payoutOperators.has(operator) ? undefined : ["Choose a supported Mobile Money operator."],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);

  const seller: any = await Store.findById(req.seller!.id);
  if (!seller) throw new AppError("Store not found.", 404);
  seller.payoutDetails = {
    beneficiaryName,
    phone,
    operator,
    updatedAt: new Date(),
  };
  await seller.save();
  res.json({ data: { payoutDetails: seller.payoutDetails, monetbilEnabled: isMonetbilDisbursementConfigured(), payoutSchedule: batchScheduleDescription() } });
}

export async function getMySellerPayoutBatches(req: Request, res: Response): Promise<void> {
  await connection();
  const batches = await SellerPayoutBatch.find({ sellerId: new mongoose.Types.ObjectId(req.seller!.id) })
    .sort({ scheduledAt: -1 })
    .limit(100)
    .lean();
  res.json({ data: { batches, payoutSchedule: batchScheduleDescription(), monetbilEnabled: isMonetbilDisbursementConfigured() } });
}

export async function getAdminSellerPayoutBatches(req: Request, res: Response): Promise<void> {
  await connection();
  const sellerId = String(req.params.sellerId ?? "");
  if (!mongoose.Types.ObjectId.isValid(sellerId)) throw new AppError("Store not found.", 404);
  const batches = await SellerPayoutBatch.find({ sellerId: new mongoose.Types.ObjectId(sellerId) })
    .sort({ scheduledAt: -1 })
    .limit(100)
    .lean();
  res.json({ data: { batches, payoutSchedule: batchScheduleDescription(), monetbilEnabled: isMonetbilDisbursementConfigured() } });
}

const PAYOUT_BATCH_STATUSES = new Set([
  "queued",
  "initiating",
  "processing",
  "paid",
  "failed",
  "unknown",
  "cancelled",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function destinationLabel(batch: any): string | null {
  const destination = batch?.destination;
  if (!destination) return null;
  const name = String(destination.beneficiaryName ?? "").trim();
  const phone = String(destination.phone ?? "").trim();
  const operator = String(destination.operator ?? "").trim();
  const parts = [name, phone].filter(Boolean);
  if (parts.length === 0 && !operator) return null;
  return `${parts.join(" · ")}${operator ? ` (${operator})` : ""}`;
}

/**
 * Platform-wide payout batches: unlike the per-store endpoint this lists every
 * seller's batches so Finance/Payouts can reconcile them from one screen.
 */
export async function getAdminPlatformPayoutBatches(req: Request, res: Response): Promise<void> {
  await connection();

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const skip = (page - 1) * limit;
  const status = String(req.query.status ?? "").trim();
  const search = String(req.query.search ?? "").trim();

  const query: Record<string, any> = {};
  if (status) {
    if (!PAYOUT_BATCH_STATUSES.has(status)) {
      throw new ValidationError({ status: ["Unknown payout batch status"] });
    }
    query.status = status;
  }

  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    const stores = await Store.find({ businessName: re })
      .select("_id")
      .lean();
    query.$or = [
      { processingNumber: re },
      ...(stores.length ? [{ sellerId: { $in: stores.map((store: any) => store._id) } }] : []),
    ];
  }

  const [batches, total] = await Promise.all([
    SellerPayoutBatch.find(query)
      .sort({ scheduledAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    SellerPayoutBatch.countDocuments(query),
  ]);

  const sellerIds = [
    ...new Set(batches.map((batch: any) => String(batch.sellerId))),
  ];
  const stores = sellerIds.length
    ? await Store.find({ _id: { $in: sellerIds } })
        .select("businessName")
        .lean()
    : [];
  const storeNames = new Map<string, string>(
    stores.map((store: any) => [String(store._id), String(store.businessName ?? "")]),
  );

  res.json({
    data: {
      batches: batches.map((batch: any) => ({
        _id: String(batch._id),
        sellerId: String(batch.sellerId),
        storeName: storeNames.get(String(batch.sellerId)) ?? null,
        amount: Number(batch.amount) || 0,
        currency: String(batch.currency ?? "XAF"),
        status: String(batch.status ?? "queued"),
        periodKey: String(batch.periodKey ?? ""),
        periodStart: batch.periodStart ?? null,
        // Batches cover one weekly period starting at `periodStart`.
        periodEnd: batch.periodStart
          ? new Date(new Date(batch.periodStart).getTime() + 7 * 24 * 60 * 60 * 1000)
          : null,
        scheduledAt: batch.scheduledAt ?? null,
        processingNumber: String(batch.processingNumber ?? ""),
        destinationLabel: destinationLabel(batch),
        orderCount: Array.isArray(batch.allocations) ? batch.allocations.length : 0,
        createdAt: batch.createdAt ?? null,
      })),
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
    },
  });
}

export async function initiateSellerPayout(req: Request, res: Response): Promise<void> {
  await connection();
  if (!isMonetbilDisbursementConfigured()) {
    throw new AppError(
      "Store payouts are disabled. Confirm Monetbil marketplace payout support, configure production credentials, and explicitly enable MONETBIL_DISBURSEMENTS_ENABLED first.",
      503,
    );
  }

  const sellerId = String(req.params.sellerId ?? "");
  const orderNumber = String(req.params.orderNumber ?? "");
  if (!mongoose.Types.ObjectId.isValid(sellerId)) throw new AppError("Store not found.", 404);
  const seller: any = await Store.findById(sellerId).select("businessName payoutDetails");
  if (!seller) throw new AppError("Store not found.", 404);
  const details = seller.payoutDetails;
  if (!details?.beneficiaryName || !details?.phone || !payoutOperators.has(details.operator)) {
    throw new AppError("This store has not completed Monetbil payout details.", 409);
  }

  const order: any = await Order.findOne({
    orderNumber,
    "sellerFulfillments.sellerId": new mongoose.Types.ObjectId(sellerId),
  });
  if (!order) throw new AppError("Store order not found.", 404);
  const group: any = order.sellerFulfillments?.find(
    (entry: any) => String(entry.sellerId) === sellerId,
  );
  if (!group) throw new AppError("Store fulfillment not found.", 404);
  if (group.legacyReadOnly) throw new AppError("Legacy payments cannot be paid out from imported order totals.", 409);
  const paymentMethod = String(group.payment?.method ?? order.paymentMethod).toLowerCase().replace(/[^a-z]/g, "");
  if (paymentMethod === "cashondelivery") {
    throw new AppError("Legacy cash-on-delivery orders were paid directly to the store and are not disbursed by Monetbil.", 409);
  }
  if (paymentMethod !== "mobilemoney" || group.payment?.provider !== "monetbil") {
    throw new AppError("This store payment is not eligible for a Monetbil withdrawal.", 409);
  }
  if (group.payment?.status !== "paid") {
    throw new AppError("The store's allocated order payment has not been collected yet.", 409);
  }
  if (group.status !== "delivered") {
    throw new AppError("The store fulfillment must be delivered before its online payment can be paid out.", 409);
  }
  const amount = Math.round(Number(group.payment?.amount ?? group.codAmount));
  if (!Number.isSafeInteger(amount) || amount < 1) throw new AppError("This store order has no payable balance.", 409);
  const previousStatus = String(group.payment?.payout?.status ?? "not_configured");
  if (["processing", "paid", "unknown"].includes(previousStatus)) {
    throw new AppError(`A payout for this store order is already ${previousStatus}.`, 409);
  }

  const payoutId = new mongoose.Types.ObjectId();
  const processingNumber = `NVP-${Date.now()}-${randomBytes(6).toString("hex").toUpperCase()}`;
  const attempt = await SellerPayout.countDocuments({ orderId: order._id, fulfillmentId: group._id }) + 1;
  let payout: any;
  try {
    payout = await SellerPayout.create({
      _id: payoutId,
      sellerId: seller._id,
      orderId: order._id,
      orderNumber,
      fulfillmentId: group._id,
      attempt,
      processingNumber,
      amount,
      currency: "XAF",
      provider: "monetbil",
      status: "initiating",
      destination: {
        beneficiaryName: details.beneficiaryName,
        phone: details.phone,
        operator: details.operator,
      },
      requestedBy: new mongoose.Types.ObjectId(req.user!.id),
      initiatedAt: new Date(),
    });
  } catch (error) {
    if ((error as any)?.code === 11000) {
      throw new AppError("A payout attempt for this store order is already being created.", 409);
    }
    throw error;
  }

  const claim = await Order.updateOne(
    {
      _id: order._id,
      sellerFulfillments: {
        $elemMatch: {
          _id: group._id,
          sellerId: new mongoose.Types.ObjectId(sellerId),
          "payment.status": "paid",
          "payment.payout.status": { $in: ["not_configured", "failed"] },
        },
      },
    },
    {
      $set: {
        "sellerFulfillments.$.payment.payout.status": "processing",
        "sellerFulfillments.$.payment.payout.payoutId": payoutId,
      },
    },
  );
  if (!claim.modifiedCount) {
    await payout.deleteOne();
    throw new AppError("The payout status changed. Refresh the store order and try again.", 409);
  }

  let result;
  try {
    result = await requestMonetbilDisbursement({
      processingNumber,
      phone: details.phone,
      operator: details.operator,
      amount,
    });
  } catch (error: any) {
    // A timeout can occur after Monetbil accepted the request. Keep the
    // transfer locked as unknown so a human reconciles it before retrying.
    const status = error instanceof AppError ? "failed" : "unknown";
    payout.status = status;
    payout.providerMessage = error?.message ? String(error.message).slice(0, 500) : "Payout result is unknown.";
    if (status === "failed") payout.completedAt = new Date();
    await payout.save();
    await updatePayoutFulfillment(payout, status, payoutId);
    if (error instanceof AppError) throw error;
    throw new AppError("Monetbil's response was not received. Check the Monetbil dashboard before retrying this payout.", 502);
  }

  // A callback may race this response; retain a final state already written
  // by the callback instead of replacing it with a queued response.
  const stored = await SellerPayout.findOneAndUpdate(
    { _id: payoutId, status: { $in: ["initiating", "processing"] } },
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
  );
  const current = stored ?? await SellerPayout.findById(payoutId);
  const status = current?.status && current.status !== "initiating"
    ? current.status
    : result.status;
  await updatePayoutFulfillment(current ?? payout, status, payoutId);
  res.status(result.status === "failed" ? 502 : 200).json({
    data: {
      payout: current?.toObject() ?? payout.toObject(),
      message: result.message,
    },
  });
}

export async function handleMonetbilPayoutNotification(req: Request, res: Response): Promise<void> {
  const params: Record<string, unknown> = { ...req.query, ...(req.body ?? {}) };
  if (!validToken(params.token ?? params.key)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const notification = normalizeMonetbilPayoutCallback(params);
  if (!notification) {
    res.status(400).json({ error: "Invalid payout notification." });
    return;
  }
  await connection();
  const payout = await SellerPayout.findOne({ processingNumber: notification.processingNumber });
  if (!payout) {
    const batch = await SellerPayoutBatch.findOne({ processingNumber: notification.processingNumber });
    if (!batch) {
      res.status(404).json({ error: "Payout not found." });
      return;
    }
    const batchUpdate = await SellerPayoutBatch.updateOne(
      { _id: batch._id, status: { $in: ["initiating", "processing", "unknown"] } },
      {
        $set: {
          status: notification.status,
          ...(notification.transactionId ? { providerTransactionId: notification.transactionId } : {}),
          ...(notification.operatorTransactionId ? { operatorTransactionId: notification.operatorTransactionId } : {}),
          ...(notification.message ? { providerMessage: notification.message } : {}),
          completedAt: notification.status === "processing" ? null : new Date(),
        },
      },
    );
    const latestBatch = await SellerPayoutBatch.findById(batch._id);
    if (latestBatch && ["processing", "paid", "failed", "unknown"].includes(String(latestBatch.status))) {
      await updateBatchStatus(latestBatch, latestBatch.status as "processing" | "paid" | "failed" | "unknown");
    }
    res.json({ ok: true, updated: batchUpdate.modifiedCount > 0 });
    return;
  }
  const update = await SellerPayout.updateOne(
    { _id: payout._id, status: { $in: ["initiating", "processing", "unknown"] } },
    {
      $set: {
        status: notification.status,
        ...(notification.transactionId ? { providerTransactionId: notification.transactionId } : {}),
        ...(notification.operatorTransactionId ? { operatorTransactionId: notification.operatorTransactionId } : {}),
        ...(notification.message ? { providerMessage: notification.message } : {}),
        completedAt: notification.status === "processing" ? null : new Date(),
      },
    },
  );
  const latest = await SellerPayout.findById(payout._id);
  if (latest && latest.status !== "initiating") {
    await updatePayoutFulfillment(latest, latest.status, latest._id);
  }
  res.json({ ok: true, updated: update.modifiedCount > 0 });
}

export async function reconcileSellerPayoutBatch(req: Request, res: Response): Promise<void> {
  await connection();
  const batchId = String(req.params.batchId ?? "");
  const status = String(req.body?.status ?? "");
  const note = String(req.body?.note ?? "").trim().slice(0, 1000);
  if (!mongoose.Types.ObjectId.isValid(batchId)) throw new AppError("Payout batch not found.", 404);
  if (status !== "paid" && status !== "failed") {
    throw new ValidationError({ status: ["Choose paid or failed after checking Monetbil."] });
  }
  if (note.length < 3) throw new ValidationError({ note: ["A reconciliation note is required."] });
  const now = new Date();
  const batch: any = await SellerPayoutBatch.findOneAndUpdate(
    { _id: batchId, status: { $in: ["processing", "unknown"] } },
    {
      $set: {
        status,
        completedAt: now,
        reconciledBy: new mongoose.Types.ObjectId(req.user!.id),
        reconciledAt: now,
        reconciliationNote: note,
      },
    },
    { new: true },
  );
  if (!batch) throw new AppError("This payout batch was already completed or reconciled. Refresh the page.", 409);
  await updateBatchStatus(batch, status);
  res.json({ data: batch.toObject() });
}

export async function reconcileSellerPayout(req: Request, res: Response): Promise<void> {
  await connection();
  const payoutId = String(req.params.payoutId ?? "");
  const status = String(req.body?.status ?? "");
  const note = String(req.body?.note ?? "").trim().slice(0, 1000);
  if (!mongoose.Types.ObjectId.isValid(payoutId)) throw new AppError("Payout not found.", 404);
  if (status !== "paid" && status !== "failed") {
    throw new ValidationError({ status: ["Choose paid or failed after checking Monetbil."] });
  }
  if (note.length < 3) throw new ValidationError({ note: ["A reconciliation note is required."] });

  const now = new Date();
  const result = await SellerPayout.findOneAndUpdate(
    { _id: payoutId, status: { $in: ["processing", "unknown"] } },
    {
      $set: {
        status,
        completedAt: now,
        reconciledBy: new mongoose.Types.ObjectId(req.user!.id),
        reconciledAt: now,
        reconciliationNote: note,
      },
    },
    { new: true },
  );
  if (!result) throw new AppError("This payout was already completed or reconciled. Refresh the store order.", 409);
  await updatePayoutFulfillment(result, status, result._id);
  res.json({ data: result.toObject() });
}
