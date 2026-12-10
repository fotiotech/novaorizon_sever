import mongoose, { Schema, Types, Model } from "mongoose";

export type ProductEditRequestStatus =
  | "pending_review"
  | "changes_requested"
  | "approved";

export interface IProductEditRequest {
  sellerId: Types.ObjectId;
  productId: Types.ObjectId;
  changes: Record<string, unknown>;
  status: ProductEditRequestStatus;
  reviewNote?: string | null;
  reviewedBy?: Types.ObjectId | null;
  reviewedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ProductEditRequestModel = Model<IProductEditRequest>;

const ProductEditRequestSchema = new Schema<IProductEditRequest>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Seller", required: true, index: true },
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
    changes: { type: Schema.Types.Mixed, required: true, default: {} },
    status: {
      type: String,
      enum: ["pending_review", "changes_requested", "approved"],
      default: "pending_review",
      index: true,
    },
    reviewNote: { type: String, default: null, trim: true, maxlength: 2000 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

ProductEditRequestSchema.index({ status: 1, updatedAt: -1 });
ProductEditRequestSchema.index({ sellerId: 1, productId: 1, updatedAt: -1 });

const ProductEditRequest: ProductEditRequestModel =
  (mongoose.models.ProductEditRequest as ProductEditRequestModel | undefined) ??
  (mongoose.model("ProductEditRequest", ProductEditRequestSchema) as unknown as ProductEditRequestModel);

export default ProductEditRequest;
