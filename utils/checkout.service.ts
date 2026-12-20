import { randomBytes } from "node:crypto";
import mongoose from "mongoose";
import Product from "../models/Product.js";
import SellerListing from "../models/SellerListing.js";
import Order from "../models/Order.js";
import Shipping from "../models/Shipping.js";
import Address from "../models/Address.js";
import Carrier from "../models/Carrier.js";
import { PaymentMethod } from "../models/PaymentMethod.js";
import { connection } from "../config/db.js";
import { loadStoreCarriersByStore } from "./store-carriers.js";
import {
  extractCarrierIds,
  parseEstimateDays,
  selectPlatformShipping,
  selectStoreShipping,
  type SelectedShipping,
} from "./store-shipping.js";
import { releaseOrderItem, reserveSellerListing } from "./inventory.js";
import { notifyAdminsAboutNewOrder } from "./notification.service.js";
import { expireUnconfirmedSellerFulfillments, sellerConfirmationTimeoutMs } from "./seller-fulfillment.js";
import {
  previewCartDiscounts,
  type Cart as PromotionCart,
} from "./promotions.service.js";

/**
 * Server-side checkout.
 *
 * Ported from the storefront's `lib/checkout.ts`: the browser may only choose
 * products, quantities, addresses, a carrier and a payment method. Every
 * monetary value is recomputed here from the database.
 */

export interface CheckoutItemInput {
  productId: string;
  quantity: number;
  variant?: string;
  sellerListingId?: string;
}

export interface CheckoutAddress {
  street?: string;
  city?: string;
  region?: string;
  address?: string;
  country?: string;
  carrier?: string;
}

export interface CreateCheckoutOrderInput {
  idempotencyKey?: string;
  items: CheckoutItemInput[];
  appliedCodes?: string[];
  carrierId?: string;
  shippingAddress: CheckoutAddress;
  billingAddress?: CheckoutAddress;
  billingAddressId?: string | null;
  paymentMethod: string;
  paymentMethodId?: string | null;
  paymentPhone?: string | null;
  customerPhone?: string | null;
  guest?: { firstName?: string; lastName?: string; email?: string; phone?: string };
  notes?: string;
}

export interface CompleteAddress {
  street: string;
  city: string;
  region: string;
  address: string;
  country: string;
}

export interface CheckoutOrderSummary {
  orderNumber: string;
  orderId: string;
  paymentStatus: string;
  orderStatus: string;
  subtotal: number;
  tax: number;
  discount: number;
  shippingCost: number;
  total: number;
  paymentMethod: string;
  inventoryStatus: string;
  shippingStatus: string;
  shippingDate?: string;
  deliveryDate?: string;
  statusHistory: Array<{ status: string; at?: string; note?: string }>;
  returnReason?: string;
  returnRequestedAt?: string;
  returnStatus: string;
  refundAmount: number;
  refundStatus: string;
  cancellationReason?: string;
  cancelledAt?: string;
  shipment?: {
    carrier: string;
    shippingMethod: string;
    status: string;
    trackingNumber?: string;
    shippedAt?: string;
    deliveredAt?: string;
  } | null;
  /** Flat tracking fields for clients that do not read the nested `shipment`. */
  trackingNumber?: string | null;
  carrier?: string | null;
  shipmentStatus?: string | null;
  products: Array<{
    productId: string;
    name: string;
    quantity: number;
    price: number;
    variantId?: string;
    variantLabel?: string;
    sellerName?: string;
  }>;
  sellerFulfillments?: Array<{
    id: string;
    sellerName: string;
    status: string;
    codStatus: string;
    codAmount: number;
    deliveryFee: number;
    carrierId?: string | null;
    carrierName?: string | null;
    deliveryTime?: string | null;
    returnStatus: string;
    returnStatusNote?: string | null;
    returnItemsVerifiedAt?: string | null;
    deliveryEstimateDays: number;
    deliveryInstructions?: string | null;
    payment?: {
      method: string;
      status: string;
      amount: number;
      currency: string;
      provider?: string | null;
      providerReference?: string | null;
      payout: { status: string; payoutId?: string | null; batchId?: string | null; eligibleAt?: string | null };
    };
  }>;
  shippingAddress: CompleteAddress & { carrier?: string };
  billingAddress: CompleteAddress;
  createdAt?: string;
  paidAt?: string;
}

export interface CheckoutActor {
  userId?: string | null;
  guestId?: string | null;
  /** Convenience values for the order contact fields. */
  email?: string | null;
  name?: string | null;
}

const PAYMENT_METHODS = new Set(["MobileMoney", "PayPal", "CashOnDelivery"]);
const MAX_ITEMS = 50;
const MAX_QTY = 99;

function clean(value: unknown, max = 200): string {
  return String(value ?? "")
    .trim()
    .slice(0, max);
}

function normalizeAddress(input: CheckoutAddress): CompleteAddress {
  const street = clean(input.street, 300);
  return {
    street,
    city: clean(input.city),
    region: clean(input.region),
    address: clean(input.address, 300) || street,
    country: clean(input.country),
  };
}

function isCompleteAddress(address: CompleteAddress): boolean {
  return Boolean(
    address.street && address.city && address.region && address.country,
  );
}

function makeOrderNumber(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const random = randomBytes(4).toString("hex").toUpperCase();
  return `ORD-${date}-${random}`;
}

export function toCheckoutSummary(order: any): CheckoutOrderSummary {
  return {
    orderNumber: String(order.orderNumber),
    orderId: String(order._id),
    paymentStatus: String(order.paymentStatus),
    orderStatus: String(order.orderStatus),
    subtotal: Number(order.subtotal) || 0,
    tax: Number(order.tax) || 0,
    discount: Number(order.discount) || 0,
    shippingCost: Number(order.shippingCost) || 0,
    total: Number(order.total) || 0,
    paymentMethod: String(order.paymentMethod ?? ""),
    inventoryStatus: String(order.inventoryStatus ?? "pending"),
    shippingStatus: String(order.shippingStatus ?? "pending"),
    shippingDate: order.shippingDate || order.shippedAt
      ? new Date(order.shippingDate ?? order.shippedAt).toISOString()
      : undefined,
    deliveryDate: order.deliveryDate || order.deliveredAt
      ? new Date(order.deliveryDate ?? order.deliveredAt).toISOString()
      : undefined,
    statusHistory: (order.statusHistory ?? []).map((event: any) => ({
      status: String(event.status ?? ""),
      at: event.at ? new Date(event.at).toISOString() : undefined,
      note: event.note ? String(event.note) : undefined,
    })),
    returnReason: order.returnReason ? String(order.returnReason) : undefined,
    returnRequestedAt: order.returnRequestedAt
      ? new Date(order.returnRequestedAt).toISOString()
      : undefined,
    returnStatus: String(order.returnStatus ?? "not_requested"),
    refundAmount: Number(order.refundAmount) || 0,
    refundStatus: String(order.refundStatus ?? "not_applicable"),
    cancellationReason: order.cancellationReason
      ? String(order.cancellationReason)
      : undefined,
    cancelledAt: order.cancelledAt
      ? new Date(order.cancelledAt).toISOString()
      : undefined,
    products: (order.products ?? []).map((p: any) => ({
      productId: String(p.productId),
      name: String(p.name),
      quantity: Number(p.quantity) || 0,
      price: Number(p.price) || 0,
      variantId: p.variantId ? String(p.variantId) : undefined,
      variantLabel: p.variantLabel ? String(p.variantLabel) : undefined,
      sellerName: p.sellerName ? String(p.sellerName) : undefined,
      sellerCancelled: p.sellerCancelled === true,
    })),
    sellerFulfillments: (order.sellerFulfillments ?? []).map((group: any) => ({
      id: String(group._id),
      sellerName: String(group.sellerName ?? "Seller"),
      status: String(group.status ?? "awaiting_seller_confirmation"),
      codStatus: String(group.codStatus ?? "cash_due"),
      codAmount: Number(group.codAmount) || 0,
      deliveryFee: Number(group.deliveryFee) || 0,
      carrierId: group.carrierId ? String(group.carrierId) : null,
      carrierName: group.carrierName ? String(group.carrierName) : null,
      deliveryTime: group.deliveryTime ? String(group.deliveryTime) : null,
      returnStatus: String(group.returnStatus ?? "not_requested"),
      returnStatusNote: group.returnStatusNote ? String(group.returnStatusNote) : null,
      returnItemsVerifiedAt: group.returnItemsVerifiedAt ? new Date(group.returnItemsVerifiedAt).toISOString() : null,
      deliveryEstimateDays: Number(group.deliveryEstimateDays) || 3,
      deliveryInstructions: group.deliveryInstructions ? String(group.deliveryInstructions) : undefined,
      payment: group.payment ? {
        method: String(group.payment.method ?? ""),
        status: String(group.payment.status ?? "pending"),
        amount: Number(group.payment.amount) || 0,
        currency: String(group.payment.currency ?? "XAF"),
        provider: group.payment.provider ? String(group.payment.provider) : null,
        providerReference: group.payment.providerReference ? String(group.payment.providerReference) : null,
        payout: {
          status: String(group.payment.payout?.status ?? "not_configured"),
          payoutId: group.payment.payout?.payoutId ? String(group.payment.payout.payoutId) : null,
          batchId: group.payment.payout?.batchId ? String(group.payment.payout.batchId) : null,
          eligibleAt: group.payment.payout?.eligibleAt ? new Date(group.payment.payout.eligibleAt).toISOString() : null,
        },
      } : undefined,
    })),
    shippingAddress: {
      street: String(order.shippingAddress?.street ?? ""),
      city: String(order.shippingAddress?.city ?? ""),
      region: String(order.shippingAddress?.region ?? ""),
      address: String(order.shippingAddress?.address ?? ""),
      country: String(order.shippingAddress?.country ?? ""),
      carrier: order.shippingAddress?.carrier
        ? String(order.shippingAddress.carrier)
        : undefined,
    },
    billingAddress: {
      street: String(order.billingAddress?.street ?? ""),
      city: String(order.billingAddress?.city ?? ""),
      region: String(order.billingAddress?.region ?? ""),
      address: String(order.billingAddress?.address ?? ""),
      country: String(order.billingAddress?.country ?? ""),
    },
    createdAt: order.createdAt
      ? new Date(order.createdAt).toISOString()
      : undefined,
    paidAt: order.paidAt ? new Date(order.paidAt).toISOString() : undefined,
  };
}

export type CreateCheckoutOrderResult =
  | { success: true; order: CheckoutOrderSummary; reused: boolean }
  | { success: false; error: string };

function findVariant(product: any, ref: string): any | null {
  if (!Array.isArray(product?.variants)) return null;
  const wanted = String(ref);
  return (
    product.variants.find(
      (v: any) =>
        String(v?.variantId ?? "") === wanted ||
        String(v?._id ?? "") === wanted ||
        String(v?.sku ?? "") === wanted ||
        String(v?.value ?? "") === wanted,
    ) ?? null
  );
}

function variantIdentity(variant: any): string | null {
  if (!variant) return null;
  const id = variant.variantId ?? variant._id ?? variant.sku ?? null;
  return id ? String(id) : null;
}

function variantLabel(variant: any): string | null {
  if (!variant) return null;
  const skip = new Set([
    "variantId",
    "_id",
    "sku",
    "price",
    "quantity",
    "reserved",
    "lowStockThreshold",
    "images",
    "image",
  ]);
  const parts = Object.entries(variant)
    .filter(([k, v]) => !skip.has(k) && v !== null && v !== "" && v !== undefined)
    .map(([, v]) => String(v));
  return parts.length ? parts.join(" / ") : null;
}

export async function createCheckoutOrder(
  input: CreateCheckoutOrderInput,
  actor: CheckoutActor,
): Promise<CreateCheckoutOrderResult> {
  const reservedSellerStock: Array<{
    listingId: string;
    listingVariantId: string | null;
    quantity: number;
  }> = [];
  let orderCommitted = false;
  try {
    await connection();
    await expireUnconfirmedSellerFulfillments();

    const userId = actor.userId ?? null;
    const guestId = userId ? null : (actor.guestId ?? null);

    const items = Array.isArray(input.items) ? input.items : [];
    if (items.length === 0 || items.length > MAX_ITEMS) {
      return { success: false, error: "Your cart is empty or too large." };
    }

    const paymentMethod = clean(input.paymentMethod, 40);
    if (!PAYMENT_METHODS.has(paymentMethod)) {
      return { success: false, error: "Unsupported payment method." };
    }

    const shippingAddress = normalizeAddress(input.shippingAddress ?? {});
    if (!isCompleteAddress(shippingAddress)) {
      return {
        success: false,
        error: "A complete shipping address is required.",
      };
    }

    const billingAddress = input.billingAddress
      ? normalizeAddress(input.billingAddress)
      : shippingAddress;
    if (!isCompleteAddress(billingAddress)) {
      return {
        success: false,
        error: "A complete billing address is required.",
      };
    }

    if (!userId) {
      const email = clean(input.guest?.email, 200).toLowerCase();
      const firstName = clean(input.guest?.firstName, 80);
      const lastName = clean(input.guest?.lastName, 80);
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return { success: false, error: "A valid email address is required." };
      }
      if (!firstName || !lastName) {
        return { success: false, error: "First and last name are required." };
      }
      if (!guestId) {
        return { success: false, error: "Missing guest session." };
      }
    }

    const idempotencyKey =
      clean(input.idempotencyKey, 120) ||
      `srv-${randomBytes(16).toString("hex")}`;

    const ownerFilter: Record<string, any> = userId
      ? { userId: new mongoose.Types.ObjectId(userId) }
      : { guestId };

    const existing: any = await Order.findOne({
      idempotencyKey,
      ...ownerFilter,
    }).lean();
    if (existing) {
      return { success: true, order: toCheckoutSummary(existing), reused: true };
    }

    // Resolve products and prices from the database.
    const ids = Array.from(new Set(items.map((i) => clean(i.productId, 40))));
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return { success: false, error: "One of the cart items is invalid." };
    }

    const products = await Product.find({
      _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
      status: { $nin: ["draft", "inactive"] },
    })
      .select(
        "name price listPrice images quantity status categoryId brand hasVariants variants",
      )
      .lean();

    const productMap = new Map(products.map((p: any) => [String(p._id), p]));
    const listingDocs: any[] = await SellerListing.find({
      productId: { $in: products.map((p: any) => p._id) },
      isActive: true,
    })
      .populate({
        path: "sellerId",
        select: "businessName status deliveryFee freeDeliveryThreshold deliveryRegions estimatedDeliveryDays pickupAddress deliveryInstructions",
        match: { status: "approved" },
      })
      .lean();
    const listingsByProduct = new Map<string, any[]>();
    for (const listing of listingDocs) {
      if (!listing.sellerId) continue;
      const key = String(listing.productId);
      const rows = listingsByProduct.get(key) ?? [];
      rows.push(listing);
      listingsByProduct.set(key, rows);
    }

    const orderProducts: Array<{
      productId: mongoose.Types.ObjectId;
      name: string;
      quantity: number;
      price: number;
      variantId?: string | null;
      variantLabel?: string | null;
      sellerId?: mongoose.Types.ObjectId | null;
      sellerName?: string | null;
      listingId?: mongoose.Types.ObjectId | null;
      listingVariantId?: string | null;
      inventoryDeducted?: boolean;
      sellerSku?: string | null;
    }> = [];
    const variantReservations: Array<{
      productId: string;
      variantIndex: number;
      quantity: number;
    }> = [];
    const promoItems: PromotionCart["items"] = [];
    const fulfillmentBySeller = new Map<string, {
      seller: any;
      itemIndexes: number[];
      subtotal: number;
      deliveryFee: number;
      preferredCarrierIds: Set<string>;
      selectedShipping?: SelectedShipping;
    }>();
    let legacyLineCount = 0;

    for (const item of items) {
      const product: any = productMap.get(clean(item.productId, 40));
      if (!product) {
        return {
          success: false,
          error: "One of the cart items is no longer available.",
        };
      }

      const quantity = Math.floor(Number(item.quantity));
      if (!Number.isFinite(quantity) || quantity < 1 || quantity > MAX_QTY) {
        return { success: false, error: "Invalid item quantity." };
      }

      const variant = item.variant ? findVariant(product, item.variant) : null;
      if (item.variant && !variant) {
        return { success: false, error: "One of the selected product variants is no longer available." };
      }

      const productListings = listingsByProduct.get(String(product._id)) ?? [];
      const wantedVariantId = variant ? String(variantIdentity(variant) ?? item.variant) : null;
      const sellerCandidates = productListings
        .map((listing: any) => {
          const listingVariants: any[] = Array.isArray(listing.variants)
            ? listing.variants
            : [];
          const listingHasVariants = listingVariants.length > 0;
          const listingVariant =
            wantedVariantId && listingHasVariants
              ? listingVariants.find(
                  (entry: any) =>
                    String(entry.variantId) === wantedVariantId &&
                    entry.isActive !== false,
                ) ?? null
              : null;
          // Variant-level listing records require a matching product variant.
          // A root-level listing (no variant records) applies to every variant.
          if (listingHasVariants && !listingVariant) return null;
          if (item.sellerListingId && String(listing._id) !== String(item.sellerListingId)) return null;
          const price = Number(listingVariant?.price ?? listing.price) || 0;
          const available = Math.max(
            0,
            Number(listingVariant?.quantity ?? listing.quantity) - Number(listingVariant?.reserved ?? listing.reserved ?? 0),
          );
          return { listing, listingVariant, price, available };
        })
        .filter(Boolean)
        .sort((a: any, b: any) => a.price - b.price) as Array<any>;
      const selectedSellerOffer = sellerCandidates.find((candidate) => candidate.available >= quantity);
      if (item.sellerListingId && !selectedSellerOffer) {
        return { success: false, error: "The selected seller offer is unavailable or out of stock." };
      }

      // Prefer the lowest-priced approved seller offer. Existing catalog items
      // without marketplace listings continue using the legacy product stock.
      const sellerOffer = selectedSellerOffer;
      if (sellerCandidates.length > 0 && !sellerOffer) {
        return {
          success: false,
          error: `The selected quantity of ${product.name || "this item"} is not available from a seller.`,
        };
      }

      // Per-variant stock wins for legacy catalog products; seller listings
      // carry their own stock pool, isolated per tenant.
      const legacyAvailable = variant
        ? Math.max(0, (Number(variant.quantity) || 0) - (Number(variant.reserved) || 0))
        : Number(product.quantity) || 0;
      const available = sellerOffer ? sellerOffer.available : legacyAvailable;
      if (available < quantity) {
        return { success: false, error: `Only ${available} unit(s) of ${product.name || "this item"} are available.` };
      }

      let unitPrice = sellerOffer?.price ?? (Number(product.price) || Number(product.listPrice) || 0);
      const variantPrice = Number(variant?.price);
      if (!sellerOffer && Number.isFinite(variantPrice) && variantPrice > 0) unitPrice = variantPrice;

      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return {
          success: false,
          error: "One of the cart items has no valid price.",
        };
      }

      const reservationId = variantIdentity(variant);
      if (variant && !sellerOffer) {
        const variantIndex = product.variants.findIndex(
          (v: any) =>
            String(v?.variantId ?? "") === String(reservationId ?? "") ||
            String(v?._id ?? "") === String(item.variant ?? "") ||
            String(v?.sku ?? "") === String(item.variant ?? "") ||
            String(v?.value ?? "") === String(item.variant ?? ""),
        );
        if (variantIndex >= 0) {
          variantReservations.push({
            productId: String(product._id),
            variantIndex,
            quantity,
          });
        }
      }

      const itemIndex = orderProducts.length;
      const seller = sellerOffer?.listing.sellerId;
      orderProducts.push({
        productId: new mongoose.Types.ObjectId(String(product._id)),
        name: clean(product.name, 200) || "Product",
        quantity,
        price: unitPrice,
        variantId: reservationId,
        variantLabel: variantLabel(variant),
        sellerId: seller ? new mongoose.Types.ObjectId(String(seller._id)) : null,
        sellerName: seller?.businessName ?? null,
        listingId: sellerOffer ? new mongoose.Types.ObjectId(String(sellerOffer.listing._id)) : null,
        listingVariantId: sellerOffer?.listingVariant ? String(sellerOffer.listingVariant.variantId) : null,
        inventoryDeducted: false,
        sellerSku: sellerOffer?.listing.sellerSku ?? null,
      });

      if (sellerOffer && seller) {
        const key = String(seller._id);
        const group = fulfillmentBySeller.get(key) ?? {
          seller,
          itemIndexes: [],
          subtotal: 0,
          deliveryFee: 0,
          preferredCarrierIds: new Set<string>(),
        };
        group.itemIndexes.push(itemIndex);
        group.subtotal += unitPrice * quantity;
        // Prefer the carrier actually selected on the offer/variant.
        for (const carrierId of [
          ...extractCarrierIds(sellerOffer.listing?.attributes?.carrier),
          ...extractCarrierIds(sellerOffer.listingVariant?.attributes?.carrier),
        ]) {
          group.preferredCarrierIds.add(carrierId);
        }
        fulfillmentBySeller.set(key, group);
      } else {
        legacyLineCount += 1;
      }

      promoItems.push({
        productId: String(product._id),
        sellerListingId: sellerOffer ? String(sellerOffer.listing._id) : undefined,
        quantity,
        unitPrice,
        categoryIds: product.categoryId ? [String(product.categoryId)] : [],
        brandId: product.brand ? String(product.brand) : undefined,
      });
    }

    if (fulfillmentBySeller.size > 0 && paymentMethod !== "CashOnDelivery") {
      return {
        success: false,
        error: "Seller listings currently support seller-coordinated cash on delivery only.",
      };
    }
    if (fulfillmentBySeller.size > 0 && legacyLineCount > 0) {
      return {
        success: false,
        error: "Seller marketplace items and Novaorizon-managed items must be checked out separately for now.",
      };
    }
    const customerPhone = clean(input.customerPhone ?? input.guest?.phone, 40);
    if (fulfillmentBySeller.size > 0 && !customerPhone) {
      return {
        success: false,
        error: "Add a phone number so the seller can coordinate COD delivery.",
      };
    }

    const subtotal = orderProducts.reduce(
      (sum, p) => sum + p.price * p.quantity,
      0,
    );

    let shippingCost = 0;
    let legacyShipping: SelectedShipping | null = null;
    if (legacyLineCount > 0) {
      const platformCarriers: any[] = await Carrier.find({ storeId: null }).lean();
      const selected = selectPlatformShipping({
        carriers: platformCarriers,
        carrierId: input.carrierId,
        subtotal,
        address: shippingAddress,
      });
      if (!selected.ok) {
        return { success: false, error: selected.error };
      }
      legacyShipping = selected.shipping;
      shippingCost += selected.shipping.fee;
    }

    if (fulfillmentBySeller.size > 0) {
      const carriersByStore = await loadStoreCarriersByStore([
        ...fulfillmentBySeller.keys(),
      ]);
      for (const [storeKey, group] of fulfillmentBySeller.entries()) {
        const seller = group.seller;
        // selectStoreShipping performs both the pickup-country availability
        // check and the serving-region/carrier selection.
        const selected = selectStoreShipping({
          store: seller,
          carriers: carriersByStore.get(storeKey) ?? [],
          preferredCarrierIds: [...group.preferredCarrierIds],
          subtotal: group.subtotal,
          address: shippingAddress,
        });
        if (!selected.ok) {
          return { success: false, error: selected.error };
        }
        group.selectedShipping = selected.shipping;
        group.deliveryFee = selected.shipping.fee;
        shippingCost += selected.shipping.fee;
      }
    }

    const promoCart: PromotionCart = {
      items: promoItems,
      subtotal,
      shippingCost,
    };

    const discountResult = await previewCartDiscounts(
      promoCart,
      { customerId: userId ?? null },
      (input.appliedCodes ?? []).map((c) => clean(c, 40)).filter(Boolean),
    );

    const discount = Math.max(
      0,
      Math.min(
        Number(discountResult.totalDiscount) || 0,
        subtotal + shippingCost,
      ),
    );
    const total = Math.max(0, subtotal + shippingCost - discount);
    const sellerFulfillmentEntries = Array.from(fulfillmentBySeller.values());
    let allocatedStoreAmount = 0;
    const sellerFulfillments = sellerFulfillmentEntries.map((group, index) => {
      // Store promotions are funded entirely by that store. Platform promotions
      // are shared proportionally across seller fulfillments.
      const groupGross = group.subtotal + group.deliveryFee;
      const orderGross = subtotal + shippingCost;
      const applied = discountResult.applied ?? [];
      const storeDiscount = applied
        .filter((promotion: any) => String(promotion.storeId ?? "") === String(group.seller._id))
        .reduce((sum: number, promotion: any) => sum + (Number(promotion.discount) || 0), 0);
      const platformDiscount = applied
        .filter((promotion: any) => !promotion.storeId)
        .reduce((sum: number, promotion: any) => sum + (Number(promotion.discount) || 0), 0);
      const discountShare = orderGross > 0
        ? Math.min(groupGross, storeDiscount + platformDiscount * (groupGross / orderGross))
        : 0;
      const codAmount = index === sellerFulfillmentEntries.length - 1
        ? Math.max(0, Math.round(total - allocatedStoreAmount))
        : Math.max(0, Math.round(groupGross - discountShare));
      allocatedStoreAmount += codAmount;
      return {
        sellerId: new mongoose.Types.ObjectId(String(group.seller._id)),
        sellerName: clean(group.seller.businessName, 120) || "Seller",
        itemIndexes: group.itemIndexes,
        status: "awaiting_seller_confirmation" as const,
        confirmationDeadline: new Date(Date.now() + sellerConfirmationTimeoutMs()),
        codStatus: "cash_due" as const,
        subtotal: group.subtotal,
        deliveryFee: group.deliveryFee,
        codAmount,
        payment: {
          method: paymentMethod,
          status: paymentMethod === "CashOnDelivery" ? "cod_pending" as const : "pending" as const,
          amount: codAmount,
          currency: "XAF" as const,
          provider: paymentMethod === "MobileMoney" ? "monetbil" : null,
          providerReference: null,
          paidAt: null,
          payout: {
            status: paymentMethod === "MobileMoney" ? "not_configured" as const : "not_applicable" as const,
            payoutId: null,
          },
        },
        carrierId:
          group.selectedShipping?.carrierId &&
          mongoose.Types.ObjectId.isValid(group.selectedShipping.carrierId)
            ? new mongoose.Types.ObjectId(group.selectedShipping.carrierId)
            : null,
        carrierName: clean(group.selectedShipping?.carrierName, 120) || null,
        deliveryTime: clean(group.selectedShipping?.eta, 80) || null,
        deliveryEstimateDays: parseEstimateDays(
          group.selectedShipping?.eta,
          Number(group.seller.estimatedDeliveryDays) || 3,
        ),
        deliveryInstructions:
          clean(group.selectedShipping?.instructions, 1000) || null,
        deliveryRegion: clean(shippingAddress.region || shippingAddress.city, 100),
      };
    });

    let billingAddressId: mongoose.Types.ObjectId | null = null;
    if (
      userId &&
      input.billingAddressId &&
      mongoose.Types.ObjectId.isValid(input.billingAddressId)
    ) {
      const owned = await Address.findOne({
        _id: input.billingAddressId,
        userId: new mongoose.Types.ObjectId(userId),
      })
        .select("_id")
        .lean();
      if (owned) {
        billingAddressId = new mongoose.Types.ObjectId(String(owned._id));
      }
    }

    let paymentMethodId: mongoose.Types.ObjectId | null = null;
    if (input.paymentMethodId) {
      if (
        !userId ||
        paymentMethod !== "MobileMoney" ||
        !mongoose.Types.ObjectId.isValid(input.paymentMethodId)
      ) {
        return {
          success: false,
          error: "This saved mobile money method is unavailable.",
        };
      }
      const ownedMethod = await PaymentMethod.findOne({
        _id: input.paymentMethodId,
        userId: new mongoose.Types.ObjectId(userId),
        methodType: "MobileMoney",
      })
        .select("_id")
        .lean();
      if (!ownedMethod) {
        return {
          success: false,
          error: "This saved mobile money method is unavailable.",
        };
      }
      paymentMethodId = new mongoose.Types.ObjectId(String(ownedMethod._id));
    }

    const email = userId
      ? clean(actor.email, 200)
      : clean(input.guest?.email, 200).toLowerCase();

    const firstName =
      clean(input.guest?.firstName, 80) ||
      clean(actor.name ?? "", 80).split(/\s+/)[0] ||
      "Customer";
    const lastName =
      clean(input.guest?.lastName, 80) ||
      clean(actor.name ?? "", 80)
        .split(/\s+/)
        .slice(1)
        .join(" ") ||
      "Customer";

    let orderNumber = makeOrderNumber();
    for (let i = 0; i < 5; i++) {
      const exists = await Order.exists({ orderNumber });
      if (!exists) break;
      orderNumber = makeOrderNumber();
    }

    for (const line of orderProducts) {
      if (!line.listingId) continue;
      const listingId = String(line.listingId);
      const listingVariantId = line.listingVariantId ?? null;
      const reserved = await reserveSellerListing(
        listingId,
        listingVariantId,
        line.quantity,
      );
      if (!reserved) {
        for (const prior of reservedSellerStock) {
          await releaseOrderItem({
            listingId: prior.listingId,
            listingVariantId: prior.listingVariantId,
            quantity: prior.quantity,
          });
        }
        reservedSellerStock.length = 0;
        return {
          success: false,
          error: "A seller offer just sold out. Refresh your cart and try again.",
        };
      }
      reservedSellerStock.push({ listingId, listingVariantId, quantity: line.quantity });
    }

    const sellerCarrierNames = Array.from(
      new Set(
        sellerFulfillments
          .map((group: any) => clean(group.carrierName, 120))
          .filter(Boolean),
      ),
    );
    const legacyCarrierId =
      legacyLineCount > 0 &&
      input.carrierId &&
      mongoose.Types.ObjectId.isValid(input.carrierId) &&
      (!legacyShipping?.carrierId ||
        legacyShipping.carrierId === input.carrierId)
        ? new mongoose.Types.ObjectId(input.carrierId)
        : null;
    const primaryCarrierId =
      legacyShipping?.carrierId && mongoose.Types.ObjectId.isValid(legacyShipping.carrierId)
        ? new mongoose.Types.ObjectId(legacyShipping.carrierId)
        : (sellerFulfillments.find((group: any) => group.carrierId)?.carrierId ??
          legacyCarrierId);
    const shippingCarrierLabel =
      clean(legacyShipping?.carrierName, 120) ||
      clean(sellerCarrierNames.join(", "), 120) ||
      undefined;

    const created: any = await Order.create({
      orderNumber,
      idempotencyKey,
      userId: userId ? new mongoose.Types.ObjectId(userId) : null,
      guestId,
      email,
      customerPhone: customerPhone || null,
      firstName,
      lastName,
      products: orderProducts,
      sellerFulfillments,
      subtotal,
      tax: 0,
      shippingCost,
      discount,
      total,
      paymentStatus: sellerFulfillments.length > 0 && paymentMethod === "CashOnDelivery"
        ? "cod_pending"
        : "pending",
      paymentMethod,
      paymentMethodId,
      paymentPhone: clean(input.paymentPhone, 24).replace(/[^\d+]/g, "") || null,
      billingAddressId,
      billingAddress,
      shippingAddress: {
        ...shippingAddress,
        carrier: shippingCarrierLabel,
      },
      carrierId: primaryCarrierId,
      orderStatus: "pending",
      shippingStatus: "pending",
      notes: clean(input.notes, 1000) || undefined,
      inventoryStatus: "pending",
      statusHistory: [{ status: "pending", at: new Date() }],
      appliedPromotions: (discountResult.applied ?? []).map((a: any) => ({
        promotionId: new mongoose.Types.ObjectId(String(a._id)),
        name: a.name,
        code: a.code,
        discount: Math.max(0, Number(a.discount) || 0),
        calculationType: a.calculationType,
      })),
    });
    orderCommitted = true;

    // Reserve the variant units for this order. Best-effort: quantity was
    // checked above; the positional increment keeps concurrent orders from
    // silently overselling the same variant.
    for (const reservation of variantReservations) {
      const path = `variants.${reservation.variantIndex}.reserved`;
      await Product.updateOne(
        {
          _id: new mongoose.Types.ObjectId(reservation.productId),
          [path]: { $exists: true },
        },
        { $inc: { [path]: reservation.quantity } },
      ).catch((err) => {
        console.error("[createCheckoutOrder] reserve failed:", err);
      });
    }

    void notifyAdminsAboutNewOrder({
      orderNumber: created.orderNumber,
      customerName:
        `${created.firstName ?? ""} ${created.lastName ?? ""}`.trim() ||
        created.email,
      total: Number(created.total) || 0,
    }).catch((err) => {
      console.error("[createCheckoutOrder] notification failed:", err);
    });

    return {
      success: true,
      order: toCheckoutSummary(created.toObject()),
      reused: false,
    };
  } catch (error: any) {
    if (!orderCommitted) {
      for (const reserved of reservedSellerStock) {
        await releaseOrderItem({
          listingId: reserved.listingId,
          listingVariantId: reserved.listingVariantId,
          quantity: reserved.quantity,
        }).catch(() => undefined);
      }
    }
    console.error("[createCheckoutOrder] failed:", error?.message ?? error);
    return { success: false, error: "Unable to create the order." };
  }
}

export async function canAccessOrder(
  order: any,
  actor: CheckoutActor,
): Promise<boolean> {
  if (!order) return false;
  if (actor.userId && order.userId)
    return String(order.userId) === String(actor.userId);
  if (!actor.userId && order.guestId && actor.guestId)
    return String(order.guestId) === String(actor.guestId);
  return false;
}

export async function getCheckoutOrder(
  orderNumber: string,
  actor: CheckoutActor,
): Promise<CheckoutOrderSummary | null> {
  const number = clean(orderNumber, 80);
  if (!number) return null;

  await connection();
  const order: any = await Order.findOne({ orderNumber: number }).lean();
  if (!order || !(await canAccessOrder(order, actor))) return null;
  const shipping: any = await Shipping.findOne({ orderId: order._id })
    .sort({ createdAt: -1 })
    .lean();
  return {
    ...toCheckoutSummary(order),
    trackingNumber: shipping?.trackingNumber
      ? String(shipping.trackingNumber)
      : null,
    carrier: shipping?.carrier ? String(shipping.carrier) : null,
    shipmentStatus: shipping?.status ? String(shipping.status) : null,
    shipment: shipping
      ? {
          carrier: String(shipping.carrier ?? ""),
          shippingMethod: String(shipping.shippingMethod ?? ""),
          status: String(shipping.status ?? ""),
          trackingNumber: shipping.trackingNumber
            ? String(shipping.trackingNumber)
            : undefined,
          shippedAt: shipping.shippedAt
            ? new Date(shipping.shippedAt).toISOString()
            : undefined,
          deliveredAt: shipping.deliveredAt
            ? new Date(shipping.deliveredAt).toISOString()
            : undefined,
        }
      : null,
  };
}
