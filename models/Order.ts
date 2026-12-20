import mongoose, { Schema, Types, Model, HydratedDocument } from "mongoose";

export type PaymentStatus =
  | "pending"
  | "cod_pending"
  | "partially_paid"
  | "paid"
  | "failed"
  | "cancelled"
  | "refunded";

export type RefundStatus =
  | "not_applicable"
  | "pending"
  | "processing"
  | "seller_coordinated"
  | "completed"
  | "failed";

export type InventoryStatus =
  | "pending"
  | "processing"
  | "deducted"
  | "shortage";

export type ShippingStatus = "pending" | "shipped" | "delivered";

export type OrderStatus =
  | "pending"
  | "confirmed"
  | "processing"
  | "shipped"
  | "delivered"
  | "return_requested"
  | "returned"
  | "cancelled"
  // Legacy values kept readable until the migration script runs.
  | "in transit"
  | "completed";

export interface IOrderStatusEvent {
  status: string;
  at: Date;
  by?: Types.ObjectId | null;
  note?: string | null;
}

export interface IOrderProduct {
  productId: Types.ObjectId;
  name: string;
  quantity: number;
  price: number;
  /** Variant identity (stable `variantId` on the product) when applicable. */
  variantId?: string | null;
  variantLabel?: string | null;
  sellerId?: Types.ObjectId | null;
  sellerName?: string | null;
  listingId?: Types.ObjectId | null;
  listingVariantId?: string | null;
  inventoryDeducted?: boolean;
  sellerSku?: string | null;
  sellerCancelled?: boolean;
  /** No catalog listing/stock record existed when legacy order ownership moved to a store. */
  legacyInventoryUntracked?: boolean;
}

export interface ISellerFulfillmentGroup {
  _id?: Types.ObjectId;
  sellerId: Types.ObjectId;
  sellerName: string;
  itemIndexes: number[];
  status: "awaiting_seller_confirmation" | "accepted" | "preparing" | "ready_for_pickup" | "out_for_delivery" | "delivered" | "delivery_failed" | "cancelled";
  codStatus: "cash_due" | "collected" | "not_collected";
  subtotal: number;
  deliveryFee: number;
  codAmount: number;
  /** Payment allocation and payout state scoped to this store's portion of the order. */
  payment?: {
    method: string;
    status: PaymentStatus;
    amount: number;
    currency: "XAF";
    provider?: string | null;
    providerReference?: string | null;
    paidAt?: Date | null;
    payout: {
      status: "not_applicable" | "not_configured" | "queued" | "processing" | "paid" | "failed" | "unknown";
      payoutId?: Types.ObjectId | null;
      batchId?: Types.ObjectId | null;
      eligibleAt?: Date | null;
    };
  };
  /** Carrier selected/calculated for this store fulfillment. */
  carrierId?: Types.ObjectId | null;
  carrierName?: string | null;
  /** Human delivery window from the carrier's matching region (e.g. "2-3 days"). */
  deliveryTime?: string | null;
  deliveryEstimateDays: number;
  deliveryRegion: string;
  deliveryInstructions?: string | null;
  deliveredAt?: Date | null;
  confirmationDeadline?: Date | null;
  /** Imported orders paid outside seller-coordinated COD are visible but not seller-editable. */
  legacyReadOnly?: boolean;
  returnStatus?: "not_requested" | "requested" | "approved_for_return" | "rejected" | "seller_refund_due" | "refunded";
  returnStatusNote?: string | null;
  returnItemsVerifiedAt?: Date | null;
  codRefundedAt?: Date | null;
  codCollectedAt?: Date | null;
  statusNote?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IOrderAddress {
  street: string;
  city: string;
  region: string;
  address: string;
  country: string;
  carrier?: string | null;
}

export interface IAppliedPromotion {
  promotionId: Types.ObjectId;
  name?: string | null;
  code?: string | null;
  discount: number;
  calculationType?: string | null;
}

export interface IOrder {
  orderNumber: string;
  transaction_id?: string | null;
  /** Null for guest checkouts — `guestId` identifies those. */
  userId?: Types.ObjectId | null;
  guestId?: string | null;
  idempotencyKey?: string | null;
  paymentGateway?: string | null;
  paymentReference?: string | null;
  appliedPromotions?: IAppliedPromotion[];
  email: string;
  customerPhone?: string | null;
  firstName: string;
  lastName: string;
  products: IOrderProduct[];
  sellerFulfillments?: ISellerFulfillmentGroup[];
  subtotal: number;
  tax: number;
  shippingCost: number;
  total: number;
  paymentStatus: PaymentStatus;
  paymentMethod: string;
  paidAt?: Date | null;
  inventoryDeducted: boolean;
  inventoryStatus: InventoryStatus;
  billingAddressId?: Types.ObjectId | null;
  paymentMethodId?: Types.ObjectId | null;
  paymentPhone?: string | null;
  billingAddress: IOrderAddress;
  shippingAddress: IOrderAddress;
  carrierId?: Types.ObjectId | null;
  shippingStatus: ShippingStatus;
  shippingDate?: Date | null;
  deliveryDate?: Date | null;
  orderStatus: OrderStatus;
  statusHistory?: IOrderStatusEvent[];
  confirmedAt?: Date | null;
  processingAt?: Date | null;
  shippedAt?: Date | null;
  deliveredAt?: Date | null;
  cancelledAt?: Date | null;
  returnedAt?: Date | null;
  refundAmount: number;
  refundStatus: RefundStatus;
  cancellationReason?: string | null;
  returnReason?: string | null;
  returnRequestedAt?: Date | null;
  returnStatus?: "not_requested" | "requested" | "approved_for_return" | "items_verified" | "rejected" | "refunded";
  refundedAt?: Date | null;
  notes?: string | null;
  couponCode?: string | null;
  discount: number;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderModel = Model<IOrder>;
export type OrderDoc = HydratedDocument<IOrder>;

const OrderProductSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true },
    price: { type: Number, required: true },
    variantId: { type: String, default: null },
    variantLabel: { type: String, default: null },
    sellerId: { type: Schema.Types.ObjectId, ref: "Store", default: null },
    sellerName: { type: String, default: null },
    listingId: { type: Schema.Types.ObjectId, ref: "SellerListing", default: null },
    listingVariantId: { type: String, default: null },
    inventoryDeducted: { type: Boolean, default: false },
    sellerSku: { type: String, default: null },
    sellerCancelled: { type: Boolean, default: false },
    legacyInventoryUntracked: { type: Boolean, default: false },
  },
  { _id: false },
);

const SellerFulfillmentGroupSchema = new Schema<ISellerFulfillmentGroup>(
  {
    sellerId: { type: Schema.Types.ObjectId, ref: "Store", required: true },
    sellerName: { type: String, required: true },
    itemIndexes: { type: [Number], default: [] },
    status: {
      type: String,
      enum: [
        "awaiting_seller_confirmation",
        "accepted",
        "preparing",
        "ready_for_pickup",
        "out_for_delivery",
        "delivered",
        "delivery_failed",
        "cancelled",
      ],
      default: "awaiting_seller_confirmation",
    },
    codStatus: {
      type: String,
      enum: ["cash_due", "collected", "not_collected"],
      default: "cash_due",
    },
    subtotal: { type: Number, required: true, min: 0 },
    deliveryFee: { type: Number, default: 0, min: 0 },
    codAmount: { type: Number, required: true, min: 0 },
    payment: {
      type: new Schema(
        {
          method: { type: String, required: true },
          status: {
            type: String,
            enum: ["pending", "cod_pending", "partially_paid", "paid", "failed", "cancelled", "refunded"],
            default: "pending",
          },
          amount: { type: Number, required: true, min: 0 },
          currency: { type: String, enum: ["XAF"], default: "XAF" },
          provider: { type: String, default: null },
          providerReference: { type: String, default: null },
          paidAt: { type: Date, default: null },
          payout: {
            status: {
              type: String,
              enum: ["not_applicable", "not_configured", "queued", "processing", "paid", "failed", "unknown"],
              default: "not_configured",
            },
            payoutId: { type: Schema.Types.ObjectId, ref: "SellerPayout", default: null },
            batchId: { type: Schema.Types.ObjectId, ref: "SellerPayoutBatch", default: null },
            eligibleAt: { type: Date, default: null },
          },
        },
        { _id: false },
      ),
      default: null,
    },
    carrierId: { type: Schema.Types.ObjectId, ref: "Carrier", default: null },
    carrierName: { type: String, default: null, trim: true, maxlength: 120 },
    deliveryTime: { type: String, default: null, trim: true, maxlength: 80 },
    deliveryEstimateDays: { type: Number, default: 3, min: 1 },
    deliveryRegion: { type: String, default: "" },
    deliveryInstructions: { type: String, default: null, maxlength: 1000 },
    deliveredAt: { type: Date, default: null },
    confirmationDeadline: { type: Date, default: null, index: true },
    legacyReadOnly: { type: Boolean, default: false },
    returnStatus: {
      type: String,
      enum: ["not_requested", "requested", "approved_for_return", "rejected", "seller_refund_due", "refunded"],
      default: "not_requested",
    },
    returnStatusNote: { type: String, default: null, maxlength: 1000 },
    returnItemsVerifiedAt: { type: Date, default: null },
    codRefundedAt: { type: Date, default: null },
    codCollectedAt: { type: Date, default: null },
    statusNote: { type: String, default: null, maxlength: 1000 },
  },
  { _id: true, timestamps: true },
);

const OrderAddressSchema = new Schema(
  {
    street: { type: String, required: true },
    city: { type: String, required: true },
    region: { type: String, required: true },
    address: { type: String, required: true },
    country: { type: String, required: true },
    carrier: { type: String, default: null },
  },
  { _id: false },
);

const OrderSchema = new Schema<IOrder, OrderModel>(
  {
    orderNumber: { type: String, required: true, unique: true },
    transaction_id: { type: String, default: null },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: false,
      default: null,
      index: true,
    },
    guestId: { type: String, default: null, index: true },
    idempotencyKey: { type: String, index: true, sparse: true },
    paymentGateway: { type: String, default: null },
    paymentReference: { type: String, default: null },
    appliedPromotions: [
      {
        _id: false,
        promotionId: {
          type: Schema.Types.ObjectId,
          ref: "Promotion",
          required: true,
        },
        name: { type: String, default: null },
        code: { type: String, default: null },
        discount: { type: Number, default: 0 },
        calculationType: { type: String, default: null },
      },
    ],
    email: { type: String, required: true },
    customerPhone: { type: String, default: null, trim: true, maxlength: 40 },
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    products: { type: [OrderProductSchema], default: [] },
    sellerFulfillments: { type: [SellerFulfillmentGroupSchema], default: [] },
    subtotal: { type: Number, required: true },
    tax: { type: Number, default: 0 },
    shippingCost: { type: Number, default: 0 },
    total: { type: Number, required: true },
    paymentStatus: {
      type: String,
      enum: [
        "pending",
        "cod_pending",
        "partially_paid",
        "paid",
        "failed",
        "cancelled",
        "refunded",
      ],
      default: "pending",
      index: true,
    },
    paymentMethod: { type: String, required: true },
    paidAt: { type: Date, default: null },
    inventoryDeducted: { type: Boolean, default: false },
    inventoryStatus: {
      type: String,
      enum: ["pending", "processing", "deducted", "shortage"],
      default: "pending",
    },
    billingAddressId: {
      type: Schema.Types.ObjectId,
      ref: "Address",
      default: null,
    },
    paymentMethodId: {
      type: Schema.Types.ObjectId,
      ref: "PaymentMethod",
      default: null,
    },
    paymentPhone: { type: String, default: null, trim: true, maxlength: 24 },
    billingAddress: { type: OrderAddressSchema, required: true },
    shippingAddress: { type: OrderAddressSchema, required: true },
    carrierId: { type: Schema.Types.ObjectId, ref: "Carrier", default: null },
    shippingStatus: {
      type: String,
      enum: ["pending", "shipped", "delivered"],
      default: "pending",
      index: true,
    },
    shippingDate: { type: Date, default: null },
    deliveryDate: { type: Date, default: null },
    orderStatus: {
      type: String,
      enum: [
        "pending",
        "confirmed",
        "processing",
        "shipped",
        "delivered",
        "in transit",
        "completed",
        "return_requested",
        "returned",
        "cancelled",
      ],
      default: "processing",
      index: true,
    },
    refundAmount: { type: Number, default: 0 },
    refundStatus: {
      type: String,
      enum: ["not_applicable", "pending", "processing", "seller_coordinated", "completed", "failed"],
      default: "not_applicable",
    },
    cancellationReason: { type: String, default: null },
    returnReason: { type: String, default: null },
    returnRequestedAt: { type: Date, default: null },
    returnStatus: {
      type: String,
      enum: ["not_requested", "requested", "approved_for_return", "items_verified", "rejected", "refunded"],
      default: "not_requested",
    },
    refundedAt: { type: Date, default: null },
    notes: { type: String, default: null },
    couponCode: { type: String, default: null },
    discount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

OrderSchema.index({ userId: 1, createdAt: -1 });
OrderSchema.index({ paymentStatus: 1, createdAt: -1 });
OrderSchema.index({ orderStatus: 1, createdAt: -1 });
OrderSchema.index({ "sellerFulfillments.sellerId": 1, createdAt: -1 });

const Order: OrderModel =
  (mongoose.models.Order as OrderModel | undefined) ??
  (mongoose.model("Order", OrderSchema) as unknown as OrderModel);

export default Order;
