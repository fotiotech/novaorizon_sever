import mongoose, { Schema, Types, Model, HydratedDocument } from "mongoose";

export type StoreStatus = "draft" | "pending" | "approved" | "rejected" | "suspended";

export interface IStoreStatusEvent {
  status: "approved" | "suspended";
  changedBy?: Types.ObjectId | null;
  at: Date;
  note: string;
}

export interface IStoreOwnerEvent {
  fromUserId: Types.ObjectId;
  toUserId: Types.ObjectId;
  changedBy: Types.ObjectId;
  at: Date;
}

export type StorePayoutOperator =
  | "CM_MTNMOBILEMONEY"
  | "CM_ORANGEMONEY"
  | "CM_EUMM";

export interface IStorePayoutDetails {
  beneficiaryName: string;
  phone: string;
  operator: StorePayoutOperator;
  updatedAt?: Date;
}

export interface IStore {
  ownerUserId: Types.ObjectId;
  businessName: string;
  legalName: string;
  slug: string;
  email: string;
  phone: string;
  payoutDetails?: IStorePayoutDetails | null;
  website?: string | null;
  registrationNumber?: string | null;
  pickupAddress: {
    street: string;
    city: string;
    region: string;
    country: string;
  };
  deliveryFee: number;
  freeDeliveryThreshold?: number | null;
  deliveryRegions: string[];
  estimatedDeliveryDays: number;
  deliveryInstructions?: string | null;
  status: StoreStatus;
  setupCompletedAt?: Date | null;
  statusNote?: string | null;
  statusHistory: IStoreStatusEvent[];
  ownerHistory: IStoreOwnerEvent[];
  commissionRateBps: number;
  followerCount: number;
  ratingAverage: number;
  ratingCount: number;
  reviewedBy?: Types.ObjectId | null;
  reviewedAt?: Date | null;
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export type StoreModel = Model<IStore>;
export type StoreDoc = HydratedDocument<IStore>;

const StoreSchema = new Schema<IStore, StoreModel>(
  {
    ownerUserId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    businessName: { type: String, required: true, trim: true, maxlength: 120 },
    legalName: { type: String, default: "", trim: true, maxlength: 160 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, default: "", trim: true, maxlength: 40 },
    payoutDetails: {
      beneficiaryName: { type: String, trim: true, maxlength: 160 },
      phone: { type: String, trim: true, maxlength: 20 },
      operator: {
        type: String,
        enum: ["CM_MTNMOBILEMONEY", "CM_ORANGEMONEY", "CM_EUMM"],
      },
      updatedAt: { type: Date, default: null },
    },
    website: { type: String, default: null, trim: true, maxlength: 300 },
    registrationNumber: { type: String, default: null, trim: true, maxlength: 100 },
    pickupAddress: {
      street: { type: String, default: "", trim: true, maxlength: 240 },
      city: { type: String, default: "", trim: true, maxlength: 100 },
      region: { type: String, default: "", trim: true, maxlength: 100 },
      country: { type: String, default: "", trim: true, uppercase: true, maxlength: 2 },
    },
    deliveryFee: { type: Number, required: true, min: 0, default: 0 },
    freeDeliveryThreshold: { type: Number, default: null, min: 0 },
    deliveryRegions: { type: [String], default: [] },
    estimatedDeliveryDays: { type: Number, default: 3, min: 1, max: 90 },
    deliveryInstructions: { type: String, default: null, trim: true, maxlength: 1000 },
    status: {
      type: String,
      enum: ["draft", "pending", "approved", "rejected", "suspended"],
      // Store setup is validated before the seller record is created, so new
      // stores are active immediately. `pending` remains for legacy records.
      default: "draft",
      index: true,
    },
    setupCompletedAt: { type: Date, default: null },
    statusNote: { type: String, default: null, trim: true, maxlength: 1000 },
    statusHistory: {
      type: [
        new Schema<IStoreStatusEvent>(
          {
            status: { type: String, enum: ["approved", "suspended"], required: true },
            changedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
            at: { type: Date, required: true, default: Date.now },
            note: { type: String, required: true, trim: true, maxlength: 1000 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    ownerHistory: {
      type: [
        new Schema<IStoreOwnerEvent>(
          {
            fromUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
            toUserId: { type: Schema.Types.ObjectId, ref: "User", required: true },
            changedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
            at: { type: Date, required: true, default: Date.now },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    // Basis points keep commission arithmetic exact. Admin can configure this later.
    commissionRateBps: { type: Number, default: 0, min: 0, max: 10000 },
    followerCount: { type: Number, default: 0, min: 0 },
    ratingAverage: { type: Number, default: 0, min: 0, max: 5 },
    ratingCount: { type: Number, default: 0, min: 0 },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
    submittedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    collection: "stores",
  },
);

const Store: StoreModel =
  (mongoose.models.Store as StoreModel | undefined) ??
  (mongoose.model("Store", StoreSchema) as unknown as StoreModel);

export default Store;
