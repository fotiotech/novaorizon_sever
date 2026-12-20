import mongoose, { Schema, Types, Model, HydratedDocument } from "mongoose";

export interface ICarrierRegion {
  region: string;
  basePrice: number;
  averageDeliveryTime: string;
}

export interface ICarrier {
  storeId?: Types.ObjectId | null;
  name: string;
  contact: string;
  email: string;
  regionsServed: ICarrierRegion[];
  costWeight: number;
  /** Optional store-wide/carrier-level free delivery threshold (XAF). */
  freeDeliveryThreshold?: number | null;
  /** Optional delivery instructions shown in storefronts and orders. */
  deliveryInstructions?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CarrierModel = Model<ICarrier>;
export type CarrierDoc = HydratedDocument<ICarrier>;

const RegionSchema = new Schema(
  {
    region: { type: String, required: true },
    basePrice: { type: Number, required: true },
    averageDeliveryTime: { type: String, required: true },
  },
  { _id: false },
);

const CarrierSchema = new Schema<ICarrier, CarrierModel>(
  {
    storeId: {
      type: Schema.Types.ObjectId,
      ref: "Store",
      default: null,
      index: true,
    },
    name: { type: String, required: true },
    contact: { type: String, required: true },
    email: { type: String, default: "", trim: true, lowercase: true },
    regionsServed: { type: [RegionSchema], required: true },
    costWeight: { type: Number, required: true },
    freeDeliveryThreshold: { type: Number, default: null, min: 0 },
    deliveryInstructions: { type: String, default: null, trim: true, maxlength: 1000 },
  },
  { timestamps: true },
);

const Carrier: CarrierModel =
  (mongoose.models.Carrier as CarrierModel | undefined) ??
  (mongoose.model("Carrier", CarrierSchema) as unknown as CarrierModel);

export default Carrier;
