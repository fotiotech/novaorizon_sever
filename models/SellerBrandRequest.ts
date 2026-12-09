import mongoose, { Schema, Types, Model } from "mongoose";

export interface ISellerBrandRequest {
  sellerId: Types.ObjectId;
  brandName: string;
  normalizedName: string;
  logoUrl?: string | null;
  website?: string | null;
  evidenceUrl?: string | null;
  message?: string | null;
  status: "pending" | "approved" | "rejected";
  brandId?: Types.ObjectId | null;
  reviewNote?: string | null;
  reviewedBy?: Types.ObjectId | null;
  reviewedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type SellerBrandRequestModel = Model<ISellerBrandRequest>;

const SellerBrandRequestSchema = new Schema<ISellerBrandRequest>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Seller", required: true, index: true },
    brandName: { type: String, required: true, trim: true, maxlength: 120 },
    normalizedName: { type: String, required: true, lowercase: true, trim: true, index: true },
    logoUrl: { type: String, default: null, trim: true },
    website: { type: String, default: null, trim: true },
    evidenceUrl: { type: String, default: null, trim: true },
    message: { type: String, default: null, trim: true, maxlength: 1500 },
    status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending", index: true },
    brandId: { type: Schema.Types.ObjectId, ref: "Brand", default: null },
    reviewNote: { type: String, default: null, trim: true, maxlength: 1000 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

SellerBrandRequestSchema.index({ sellerId: 1, normalizedName: 1, status: 1 });

const SellerBrandRequest: SellerBrandRequestModel =
  (mongoose.models.SellerBrandRequest as SellerBrandRequestModel | undefined) ??
  (mongoose.model("SellerBrandRequest", SellerBrandRequestSchema) as unknown as SellerBrandRequestModel);

export default SellerBrandRequest;
