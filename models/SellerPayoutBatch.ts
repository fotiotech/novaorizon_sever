import mongoose, { Schema, type HydratedDocument, type Model, type Types } from "mongoose";
import type { SellerPayoutOperator } from "./Seller.js";

export type SellerPayoutBatchStatus = "queued" | "initiating" | "processing" | "paid" | "failed" | "unknown" | "cancelled";

export interface ISellerPayoutBatch {
  sellerId: Types.ObjectId;
  periodKey: string;
  periodStart: Date;
  scheduledAt: Date;
  allocations: Array<{
    orderId: Types.ObjectId;
    orderNumber: string;
    fulfillmentId: Types.ObjectId;
    amount: number;
  }>;
  amount: number;
  currency: "XAF";
  provider: "monetbil";
  status: SellerPayoutBatchStatus;
  processingNumber: string;
  destination: {
    beneficiaryName: string;
    phone: string;
    operator: SellerPayoutOperator;
  };
  providerTransactionId?: string | null;
  operatorTransactionId?: string | null;
  providerMessage?: string | null;
  requestedBy?: Types.ObjectId | null;
  reconciledBy?: Types.ObjectId | null;
  reconciledAt?: Date | null;
  reconciliationNote?: string | null;
  initiatedAt?: Date | null;
  completedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type SellerPayoutBatchDoc = HydratedDocument<ISellerPayoutBatch>;
export type SellerPayoutBatchModel = Model<ISellerPayoutBatch>;

const SellerPayoutBatchSchema = new Schema<ISellerPayoutBatch, SellerPayoutBatchModel>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Seller", required: true, index: true },
    periodKey: { type: String, required: true },
    periodStart: { type: Date, required: true },
    scheduledAt: { type: Date, required: true },
    allocations: {
      type: [new Schema({
        orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true },
        orderNumber: { type: String, required: true },
        fulfillmentId: { type: Schema.Types.ObjectId, required: true },
        amount: { type: Number, required: true, min: 1 },
      }, { _id: false })],
      default: [],
    },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, enum: ["XAF"], default: "XAF" },
    provider: { type: String, enum: ["monetbil"], default: "monetbil" },
    status: {
      type: String,
      enum: ["queued", "initiating", "processing", "paid", "failed", "unknown", "cancelled"],
      default: "queued",
      index: true,
    },
    processingNumber: { type: String, required: true, unique: true, index: true },
    destination: {
      beneficiaryName: { type: String, required: true, trim: true, maxlength: 160 },
      phone: { type: String, required: true, trim: true, maxlength: 20 },
      operator: { type: String, enum: ["CM_MTNMOBILEMONEY", "CM_ORANGEMONEY", "CM_EUMM"], required: true },
    },
    providerTransactionId: { type: String, default: null, maxlength: 120 },
    operatorTransactionId: { type: String, default: null, maxlength: 120 },
    providerMessage: { type: String, default: null, maxlength: 500 },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reconciledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reconciledAt: { type: Date, default: null },
    reconciliationNote: { type: String, default: null, maxlength: 1000 },
    initiatedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

SellerPayoutBatchSchema.index({ sellerId: 1, periodKey: 1 }, { unique: true });
SellerPayoutBatchSchema.index({ sellerId: 1, createdAt: -1 });

const SellerPayoutBatch: SellerPayoutBatchModel =
  (mongoose.models.SellerPayoutBatch as SellerPayoutBatchModel | undefined) ??
  (mongoose.model("SellerPayoutBatch", SellerPayoutBatchSchema) as unknown as SellerPayoutBatchModel);

export default SellerPayoutBatch;
