import mongoose, { Schema, Types, Model, HydratedDocument } from "mongoose";

export interface ISellerVariantListing {
  variantId: string;
  sku?: string | null;
  price: number;
  quantity: number;
  reserved: number;
  attributes?: Record<string, unknown>;
  isActive: boolean;
}

export interface ISellerListing {
  sellerId: Types.ObjectId;
  productId: Types.ObjectId;
  sellerSku?: string | null;
  price: number;
  quantity: number;
  reserved: number;
  condition: "new" | "used" | "refurbished";
  attributes?: Record<string, unknown>;
  isActive: boolean;
  variants: ISellerVariantListing[];
  createdAt: Date;
  updatedAt: Date;
}

export type SellerListingModel = Model<ISellerListing>;
export type SellerListingDoc = HydratedDocument<ISellerListing>;

const VariantListingSchema = new Schema<ISellerVariantListing>(
  {
    variantId: { type: String, required: true, trim: true },
    sku: { type: String, default: null, trim: true, maxlength: 100 },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 0 },
    reserved: { type: Number, default: 0, min: 0 },
    attributes: { type: Schema.Types.Mixed, default: {} },
    isActive: { type: Boolean, default: true },
  },
  { _id: false },
);

const SellerListingSchema = new Schema<ISellerListing, SellerListingModel>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Seller", required: true, index: true },
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
    sellerSku: { type: String, default: null, trim: true, maxlength: 100 },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 0 },
    reserved: { type: Number, default: 0, min: 0 },
    condition: { type: String, enum: ["new", "used", "refurbished"], default: "new" },
    attributes: { type: Schema.Types.Mixed, default: {} },
    isActive: { type: Boolean, default: true, index: true },
    variants: { type: [VariantListingSchema], default: [] },
  },
  { timestamps: true },
);

SellerListingSchema.index({ sellerId: 1, productId: 1 }, { unique: true });
SellerListingSchema.index(
  { sellerId: 1, sellerSku: 1 },
  {
    unique: true,
    partialFilterExpression: { sellerSku: { $type: "string" } },
  },
);
SellerListingSchema.index({ productId: 1, isActive: 1, price: 1 });

const SellerListing: SellerListingModel =
  (mongoose.models.SellerListing as SellerListingModel | undefined) ??
  (mongoose.model("SellerListing", SellerListingSchema) as unknown as SellerListingModel);

export default SellerListing;
