import mongoose, { Schema, Types, Model } from "mongoose";

export interface IStoreFollow {
  storeId: Types.ObjectId;
  userId: Types.ObjectId;
  createdAt: Date;
}

export type StoreFollowModel = Model<IStoreFollow>;

const StoreFollowSchema = new Schema<IStoreFollow>(
  {
    storeId: { type: Schema.Types.ObjectId, ref: "Store", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

StoreFollowSchema.index({ storeId: 1, userId: 1 }, { unique: true });
StoreFollowSchema.index({ userId: 1, createdAt: -1 });

const StoreFollow: StoreFollowModel =
  (mongoose.models.StoreFollow as StoreFollowModel | undefined) ??
  (mongoose.model("StoreFollow", StoreFollowSchema) as unknown as StoreFollowModel);

export default StoreFollow;
