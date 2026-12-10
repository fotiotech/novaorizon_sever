import mongoose, { Schema, Types, Model } from "mongoose";

export interface IStoreReview {
  storeId: Types.ObjectId;
  userId: Types.ObjectId;
  orderNumber: string;
  rating: number;
  reviewText: string;
  createdAt: Date;
  updatedAt: Date;
}

export type StoreReviewModel = Model<IStoreReview>;

const StoreReviewSchema = new Schema<IStoreReview>(
  {
    storeId: { type: Schema.Types.ObjectId, ref: "Store", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    orderNumber: { type: String, required: true, trim: true, maxlength: 80 },
    rating: { type: Number, required: true, min: 1, max: 5 },
    reviewText: { type: String, default: "", trim: true, maxlength: 1000 },
  },
  { timestamps: true },
);

StoreReviewSchema.index({ storeId: 1, userId: 1, orderNumber: 1 }, { unique: true });
StoreReviewSchema.index({ storeId: 1, createdAt: -1 });
StoreReviewSchema.index({ userId: 1, createdAt: -1 });

const StoreReview: StoreReviewModel =
  (mongoose.models.StoreReview as StoreReviewModel | undefined) ??
  (mongoose.model("StoreReview", StoreReviewSchema) as unknown as StoreReviewModel);

export default StoreReview;
