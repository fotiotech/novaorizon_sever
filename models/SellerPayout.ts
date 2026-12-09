import mongoose, { Schema, type HydratedDocument, type Model, type Types } from "mongoose";
import type { SellerPayoutOperator } from "./Seller.js";

export type SellerPayoutStatus = "initiating" | "processing" | "paid" | "failed" | "unknown";

export interface ISellerPayout {
  sellerId: Types.ObjectId;
  orderId: Types.ObjectId;
  orderNumber: string;
  fulfillmentId: Types.ObjectId;
  attempt: number;
  processingNumber: string;
  amount: number;
  currency: "XAF";
  provider: "monetbil";
  status: SellerPayoutStatus;
  destination: {
    beneficiaryName: string;
    phone: string;
    operator: SellerPayoutOperator;
  };
  providerTransactionId?: string | null;
  operatorTransactionId?: string | null;
  providerMessage?: string | null;
  requestedBy: Types.ObjectId;
  reconciledBy?: Types.ObjectId | null;
  reconciledAt?: Date | null;
  reconciliationNote?: string | null;
  initiatedAt: Date;
  completedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type SellerPayoutDoc = HydratedDocument<ISellerPayout>;
export type SellerPayoutModel = Model<ISellerPayout>;

const SellerPayoutSchema = new Schema<ISellerPayout, SellerPayoutModel>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Seller", required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    orderNumber: { type: String, required: true, index: true },
    fulfillmentId: { type: Schema.Types.ObjectId, required: true },
    attempt: { type: Number, required: true, min: 1 },
    processingNumber: { type: String, required: true, unique: true, index: true },
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, enum: ["XAF"], default: "XAF" },
    provider: { type: String, enum: ["monetbil"], default: "monetbil" },
    status: {
      type: String,
      enum: ["initiating", "processing", "paid", "failed", "unknown"],
      default: "initiating",
      index: true,
    },
    destination: {
      beneficiaryName: { type: String, required: true, trim: true, maxlength: 160 },
      phone: { type: String, required: true, trim: true, maxlength: 20 },
      operator: {
        type: String,
        enum: ["CM_MTNMOBILEMONEY", "CM_ORANGEMONEY", "CM_EUMM"],
        required: true,
      },
    },
    providerTransactionId: { type: String, default: null, maxlength: 120 },
    operatorTransactionId: { type: String, default: null, maxlength: 120 },
    providerMessage: { type: String, default: null, maxlength: 500 },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    reconciledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reconciledAt: { type: Date, default: null },
    reconciliationNote: { type: String, default: null, maxlength: 1000 },
    initiatedAt: { type: Date, required: true, default: Date.now },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

SellerPayoutSchema.index({ sellerId: 1, createdAt: -1 });
SellerPayoutSchema.index({ orderId: 1, fulfillmentId: 1, attempt: 1 }, { unique: true });

const SellerPayout: SellerPayoutModel =
  (mongoose.models.SellerPayout as SellerPayoutModel | undefined) ??
  (mongoose.model("SellerPayout", SellerPayoutSchema) as unknown as SellerPayoutModel);

export default SellerPayout;
