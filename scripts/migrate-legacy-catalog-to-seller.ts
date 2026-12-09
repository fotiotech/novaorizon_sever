import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Brand from "../models/Brand.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Seller from "../models/Seller.js";
import SellerListing from "../models/SellerListing.js";
import User from "../models/User.js";
import { getCategoryAttributeSets } from "../utils/category-inheritance.js";

interface PlanRow {
  productId: string;
  name: string;
  reasons: string[];
  listing?: Record<string, any>;
  sourceStock?: string;
  sourceOrders?: string;
}

const [storeId, expectedOwnerId, ...options] = process.argv.slice(2);
const apply = options.includes("--apply");
const includeLegacyOrders = options.includes("--include-legacy-orders");
if (!mongoose.Types.ObjectId.isValid(storeId ?? "")) {
  throw new Error("Usage: pnpm exec tsx scripts/migrate-legacy-catalog-to-seller.ts <storeId> <adminUserId> [--include-legacy-orders] [--apply]");
}
if (!mongoose.Types.ObjectId.isValid(expectedOwnerId ?? "")) {
  throw new Error("Provide the expected owner User ID as the second argument.");
}

const terminalOrderStatuses = ["delivered", "completed", "returned", "cancelled"];
const closedPaymentStatuses = ["cancelled", "failed", "refunded"];
const categoryFieldsCache = new Map<string, any[]>();

function formKey(code: string): string {
  return code.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

async function offerFields(categoryId: string): Promise<any[]> {
  const cached = categoryFieldsCache.get(categoryId);
  if (cached) return cached;
  const sets = await getCategoryAttributeSets(categoryId);
  const fields: any[] = [];
  const walk = (groups: any[]) => {
    for (const group of groups ?? []) {
      for (const field of group.attributes ?? []) {
        if (field.isOffer === true) {
          fields.push({ ...field, formCode: formKey(field.code) });
        }
      }
      walk(group.children ?? []);
    }
  };
  for (const set of sets) walk(set.groups);
  categoryFieldsCache.set(categoryId, fields);
  return fields;
}

function attributeValue(sources: any[], field: any): unknown {
  const keys = [String(field.formCode), String(field.code)];
  for (const source of sources) {
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    const nested = source.attributes;
    for (const key of keys) {
      const direct = source[key];
      if (direct !== undefined && direct !== null && direct !== "") return direct;
      const nestedValue = nested?.[key];
      if (nestedValue !== undefined && nestedValue !== null && nestedValue !== "") return nestedValue;
    }
  }
  return undefined;
}

function sanitizeOfferValues(
  sources: any[],
  fields: any[],
  variantRow: boolean,
  hasVariants: boolean,
): { values: Record<string, unknown>; missing: string[]; invalid: string[] } {
  const allowed = fields.filter((field) =>
    !["price", "quantity"].includes(String(field.formCode)) &&
      (variantRow
        ? field.isVariantAttribute === true
        : !hasVariants || field.isVariantAttribute !== true),
  );
  const values: Record<string, unknown> = {};
  const invalid: string[] = [];
  for (const field of allowed) {
    const key = String(field.formCode);
    const value = attributeValue(sources, field);
    if (value === undefined || value === null || value === "") continue;
    if (field.type === "number") {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) invalid.push(field.name);
      else values[key] = numeric;
    } else if (field.type === "boolean") {
      values[key] = value === true || value === "true" || value === 1;
    } else if (Array.isArray(value)) {
      values[key] = value.slice(0, 50).map((item) => String(item).trim().slice(0, 300));
    } else {
      values[key] = String(value).trim().slice(0, 1000);
    }
  }
  const missing = allowed
    .filter((field) => field.isRequired && (values[field.formCode] === undefined || values[field.formCode] === ""))
    .map((field) => String(field.name));
  return { values, missing, invalid };
}

function positivePrice(...values: unknown[]): number {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function stockNumber(value: unknown): number | null {
  const number = Number(value ?? 0);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

function variantIdentity(variant: any): string {
  return String(variant?.variantId ?? variant?._id ?? variant?.sku ?? "").trim();
}

function orderAlreadyDeducted(order: any, item: any): boolean {
  const status = String(order?.orderStatus ?? "").toLowerCase();
  return item?.inventoryDeducted === true ||
    order?.inventoryDeducted === true ||
    order?.inventoryStatus === "deducted" ||
    ["delivered", "completed", "returned"].includes(status) ||
    (order?.paymentStatus === "paid" && status !== "pending");
}

function needsLegacyReservation(order: any, item: any): boolean {
  if (closedPaymentStatuses.includes(String(order?.paymentStatus ?? ""))) return false;
  if (terminalOrderStatuses.includes(String(order?.orderStatus ?? "").toLowerCase())) return false;
  return !orderAlreadyDeducted(order, item) && item?.sellerCancelled !== true;
}

function itemVariantIdentity(product: any, item: any): string | null {
  if (product?.hasVariants !== true) return null;
  const variants = Array.isArray(product.variants) ? product.variants : [];
  const wanted = String(item?.variantId ?? "").trim();
  if (wanted) {
    const matched = variants.find((variant: any) =>
      [variant?.variantId, variant?._id, variant?.sku].some((identity) =>
        identity != null && String(identity) === wanted,
      ),
    );
    return matched ? variantIdentity(matched) || null : null;
  }
  return variants.length === 1 ? variantIdentity(variants[0]) || null : null;
}

function isCashOnDelivery(method: unknown): boolean {
  const normalized = String(method ?? "").toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "cashondelivery" || normalized === "cod";
}

function legacyOrderFingerprint(orders: any[], productId: string, sellerId: string): string {
  const rows: any[] = [];
  for (const order of orders) {
    (order.products ?? []).forEach((item: any, index: number) => {
      if (String(item.productId) !== productId || item.listingId || String(item.sellerId ?? "") === sellerId) return;
      rows.push({
        orderId: String(order._id),
        index,
        quantity: Number(item.quantity) || 0,
        variantId: item.variantId ?? null,
        orderStatus: order.orderStatus ?? null,
        paymentStatus: order.paymentStatus ?? null,
        paymentMethod: order.paymentMethod ?? null,
        inventoryStatus: order.inventoryStatus ?? null,
        inventoryDeducted: order.inventoryDeducted ?? false,
        itemInventoryDeducted: item.inventoryDeducted ?? false,
      });
    });
  }
  return JSON.stringify(rows.sort((a, b) => `${a.orderId}:${a.index}`.localeCompare(`${b.orderId}:${b.index}`)));
}

function stockFingerprint(product: any): string {
  return JSON.stringify({
    quantity: Number(product.quantity) || 0,
    reserved: Number(product.reserved) || 0,
    variants: (product.variants ?? []).map((variant: any) => ({
      id: variantIdentity(variant),
      quantity: Number(variant.quantity) || 0,
      reserved: Number(variant.reserved) || 0,
    })),
  });
}

async function main() {
  await connection();
  const [seller, owner] = await Promise.all([
    Seller.findById(storeId).select("ownerUserId businessName status estimatedDeliveryDays deliveryInstructions").lean(),
    User.findById(expectedOwnerId).select("role").lean(),
  ]);
  if (!seller) throw new Error("The supplied store ID does not match a Seller record.");
  if (String(seller.ownerUserId) !== expectedOwnerId || owner?.role !== "admin") {
    throw new Error("Stop: the store is not owned by the supplied admin account.");
  }
  if (seller.status !== "approved") {
    throw new Error("Stop: activate the store before migrating its listings.");
  }

  const products: any[] = await Product.find({ status: "active" })
    .select("name status categoryId brand hasVariants price listPrice quantity reserved sku attributes variants")
    .lean();
  const [existingListings, legacyOrders] = await Promise.all([
    SellerListing.find({ sellerId: new mongoose.Types.ObjectId(storeId) })
      .select("_id productId sellerSku variants")
      .lean(),
    Order.find({ "products.listingId": null })
      .select("orderNumber orderStatus paymentStatus paymentMethod inventoryStatus inventoryDeducted products")
      .lean(),
  ]);
  const targetListingIds = new Set(existingListings.map((listing: any) => String(listing.productId)));
  const legacyOrderRows = legacyOrders.flatMap((order: any) =>
    (order.products ?? [])
      .map((item: any, index: number) => ({ order, item, index }))
      .filter(({ item }: any) =>
        !item.listingId && String(item.sellerId ?? "") !== String(storeId),
      ),
  );
  const legacyOrdersToMigrate = [...new Map(
    legacyOrderRows.map(({ order }: any) => [String(order._id), order]),
  ).values()];
  const legacyOrderProductIds = new Set(legacyOrderRows.map(({ item }: any) => String(item.productId)));
  const productsById = new Map(products.map((product) => [String(product._id), product]));
  const reservations = new Map<string, { quantity: number; variants: Record<string, number> }>();
  const unresolvedVariantProducts = new Set<string>();
  if (includeLegacyOrders) {
    for (const { order, item } of legacyOrderRows) {
      const productId = String(item.productId);
      const product = productsById.get(productId);
      if (!product || !needsLegacyReservation(order, item)) continue;
      const quantity = stockNumber(item.quantity);
      if (quantity === null) {
        unresolvedVariantProducts.add(productId);
        continue;
      }
      const reservation = reservations.get(productId) ?? { quantity: 0, variants: {} };
      if (product.hasVariants === true) {
        const identity = itemVariantIdentity(product, item);
        if (!identity) {
          unresolvedVariantProducts.add(productId);
          continue;
        }
        reservation.variants[identity] = (reservation.variants[identity] ?? 0) + quantity;
      } else {
        reservation.quantity += quantity;
      }
      reservations.set(productId, reservation);
    }
  }
  const activeBrands = await Brand.find({
    _id: { $in: [...new Set(products.map((product) => String(product.brand)))].map((id) => new mongoose.Types.ObjectId(id)) },
    status: "active",
  }).select("_id").lean();
  const activeBrandIds = new Set(activeBrands.map((brand: any) => String(brand._id)));

  const plan: PlanRow[] = [];
  for (const product of products) {
    const productId = String(product._id);
    const reasons: string[] = [];
    if (targetListingIds.has(productId)) reasons.push("already listed by target store");
    if (legacyOrderProductIds.has(productId) && !includeLegacyOrders) reasons.push("has legacy order history");
    if (includeLegacyOrders && unresolvedVariantProducts.has(productId)) {
      reasons.push("legacy order has invalid quantity or an ambiguous variant");
    }
    if (!activeBrandIds.has(String(product.brand))) reasons.push("brand is not active");
    if (Number(product.reserved) > 0) reasons.push("product stock is reserved");

    const hasVariants = product.hasVariants === true;
    const rawVariants: any[] = hasVariants && Array.isArray(product.variants) ? product.variants : [];
    if (hasVariants && rawVariants.length === 0) reasons.push("variant product has no variants");
    if (hasVariants) {
      const identities = rawVariants.map(variantIdentity);
      if (identities.some((identity) => !identity)) reasons.push("variant is missing a stable identifier");
      if (new Set(identities).size !== identities.length) reasons.push("variant identifiers are duplicated");
      if (rawVariants.some((variant) => Number(variant.reserved) > 0)) reasons.push("variant stock is reserved");
      if (rawVariants.some((variant) => stockNumber(variant.quantity) === null)) reasons.push("variant has invalid stock quantity");
      if (rawVariants.some((variant) => positivePrice(variant.price, product.price, product.listPrice) <= 0)) reasons.push("variant has no valid price");
      for (const variant of rawVariants) {
        const reservedForOrders = reservations.get(productId)?.variants[variantIdentity(variant)] ?? 0;
      if (reservedForOrders > Math.max(0, Number(variant.quantity) - (Number(variant.reserved) || 0))) {
          reasons.push(`legacy open orders exceed stock for variant ${variantIdentity(variant)}`);
        }
      }
    } else {
      if (stockNumber(product.quantity) === null) reasons.push("product has invalid stock quantity");
      if (positivePrice(product.price, product.listPrice) <= 0) reasons.push("product has no valid price");
      if ((reservations.get(productId)?.quantity ?? 0) > Math.max(0, Number(product.quantity) - (Number(product.reserved) || 0))) {
        reasons.push("legacy open orders exceed product stock");
      }
    }

    let listing: Record<string, any> | undefined;
    const categoryId = String(product.categoryId ?? "");
    const fields = categoryId ? await offerFields(categoryId) : [];
    const masterOffers = sanitizeOfferValues(
      [product, product.attributes],
      fields,
      false,
      hasVariants,
    );
    if (masterOffers.missing.length) reasons.push(`missing required offer fields: ${masterOffers.missing.join(", ")}`);
    if (masterOffers.invalid.length) reasons.push(`invalid offer fields: ${masterOffers.invalid.join(", ")}`);

    const variants: Array<Record<string, any>> = [];
    if (hasVariants) {
      for (const variant of rawVariants) {
        const attributes = sanitizeOfferValues(
          [variant.attributes, variant],
          fields,
          true,
          true,
        );
        if (attributes.missing.length) {
          reasons.push(`variant ${variantIdentity(variant)} missing offer fields: ${attributes.missing.join(", ")}`);
        }
        if (attributes.invalid.length) {
          reasons.push(`variant ${variantIdentity(variant)} has invalid offer fields: ${attributes.invalid.join(", ")}`);
        }
        variants.push({
          variantId: variantIdentity(variant),
          sku: null,
          price: positivePrice(variant.price, product.price, product.listPrice),
          quantity: stockNumber(variant.quantity) ?? 0,
          reserved: reservations.get(productId)?.variants[variantIdentity(variant)] ?? 0,
          attributes: attributes.values,
          isActive: variant.isActive !== false,
        });
      }
    }

    if (!reasons.length) {
      listing = {
        sellerId: new mongoose.Types.ObjectId(storeId),
        productId: product._id,
        sellerSku: null,
        price: hasVariants ? 0 : positivePrice(product.price, product.listPrice),
        quantity: hasVariants ? 0 : stockNumber(product.quantity),
        reserved: reservations.get(productId)?.quantity ?? 0,
        condition: "new",
        attributes: masterOffers.values,
        isActive: true,
        variants,
      };
    }

    plan.push({
      productId,
      name: String(product.name ?? "Unnamed product"),
      reasons,
      listing,
      sourceStock: stockFingerprint(product),
      sourceOrders: includeLegacyOrders
        ? legacyOrderFingerprint(legacyOrders, productId, String(storeId))
        : undefined,
    });
  }

  const eligible = plan.filter((row) => row.listing);
  const skipped = plan.filter((row) => !row.listing);
  const skipReasons = new Map<string, number>();
  for (const row of skipped) {
    for (const reason of row.reasons) {
      const key = reason.startsWith("missing required offer fields")
        ? "missing required offer fields"
        : reason.startsWith("variant ") && reason.includes("missing offer fields")
          ? "variant missing required offer fields"
          : reason;
      skipReasons.set(key, (skipReasons.get(key) ?? 0) + 1);
    }
  }

  const report: Record<string, any> = {
    mode: apply ? "apply" : "dry-run",
    includeLegacyOrders,
    storeId,
    ownerId: expectedOwnerId,
    activeProducts: plan.length,
    eligibleProducts: eligible.length,
    skippedProducts: skipped.length,
    skipReasons: Object.fromEntries([...skipReasons.entries()].sort()),
    eligibleStockUnits: eligible.reduce(
      (sum, row) => sum + Number(row.listing?.quantity ?? 0) + (row.listing?.variants ?? []).reduce(
        (variantSum: number, variant: any) => variantSum + Number(variant.quantity ?? 0),
        0,
      ),
      0,
    ),
    legacyOrderCount: legacyOrdersToMigrate.length,
    legacyOrderLines: legacyOrderRows.length,
    legacyOrderUnits: legacyOrderRows.reduce((sum: number, { item }: any) => sum + (Number(item.quantity) || 0), 0),
    legacySellerManagedCodOrders: legacyOrdersToMigrate.filter((order: any) => isCashOnDelivery(order.paymentMethod)).length,
    legacyPlatformManagedOrders: legacyOrdersToMigrate.filter((order: any) => !isCashOnDelivery(order.paymentMethod)).length,
    legacyUnitsToReserve: [...reservations.values()].reduce((sum, reservation) =>
      sum + reservation.quantity + Object.values(reservation.variants).reduce((variantSum, quantity) => variantSum + quantity, 0),
    0),
    legacyLinesWithoutActiveCatalogProduct: legacyOrderRows.filter(({ item }: any) => !productsById.has(String(item.productId))).length,
    eligible: eligible.map(({ productId, name }) => ({ productId, name })),
    skipped: skipped.map(({ productId, name, reasons }) => ({ productId, name, reasons })),
  };

  if (!apply) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const session = await mongoose.startSession();
  const appliedIds = new Set<string>();
  const changedDuringAudit: string[] = [];
  try {
    await session.withTransaction(async () => {
      appliedIds.clear();
      changedDuringAudit.length = 0;
      for (const row of eligible) {
        const productId = new mongoose.Types.ObjectId(row.productId);
        const existingListing = await SellerListing.findOne({ sellerId: storeId, productId })
          .session(session)
          .lean();
        const sourceOrders = await Order.find({
          products: { $elemMatch: { productId, listingId: null } },
        })
          .select("_id orderStatus paymentStatus paymentMethod inventoryStatus inventoryDeducted products")
          .session(session)
          .lean();
        const currentOrderFingerprint = legacyOrderFingerprint(sourceOrders as any[], row.productId, String(storeId));
        const productDoc: any = await Product.findById(productId)
          .session(session)
          .lean();
        if (
          existingListing ||
          (!includeLegacyOrders && sourceOrders.length > 0) ||
          (includeLegacyOrders && currentOrderFingerprint !== row.sourceOrders) ||
          !productDoc ||
          productDoc.status !== "active"
        ) {
          changedDuringAudit.push(row.productId);
          continue;
        }
        if (stockFingerprint(productDoc) !== row.sourceStock) {
          changedDuringAudit.push(row.productId);
          continue;
        }

        if (!row.listing) {
          throw new Error(`Migration plan is missing a listing for product ${row.productId}; aborting transaction.`);
        }
        await SellerListing.create([row.listing], { session });
        const nextVariants = productDoc.hasVariants
          ? (productDoc.variants ?? []).map((variant: any) => ({
            ...(typeof variant?.toObject === "function" ? variant.toObject() : variant),
            quantity: 0,
            reserved: 0,
          }))
          : productDoc.variants;
        const update = await Product.updateOne(
          { _id: productId, status: "active" },
          {
            $set: {
              quantity: 0,
              reserved: 0,
              stock_quantity: 0,
              stockQuantity: 0,
              stockStatus: "out_of_stock",
              stock_status: "out_of_stock",
              ...(productDoc.hasVariants ? { variants: nextVariants } : {}),
            },
          },
          { session },
        );
        if (update.matchedCount !== 1) {
          throw new Error(`Stock transfer could not update product ${row.productId}; aborting transaction.`);
        }
        appliedIds.add(row.productId);
      }
      if (includeLegacyOrders && changedDuringAudit.length > 0) {
        throw new Error("The catalog or order data changed after the dry run; transaction aborted. Run a fresh dry run.");
      }

      const migratedOrderStats = {
        orders: 0,
        lines: 0,
        untrackedLines: 0,
        sellerFulfillments: 0,
        readOnlySellerFulfillments: 0,
      };
      if (includeLegacyOrders) {
        const targetListings: any[] = await SellerListing.find({
          sellerId: new mongoose.Types.ObjectId(storeId),
        }).session(session).lean();
        const listingByProduct = new Map(targetListings.map((listing) => [String(listing.productId), listing]));
        const legacyOrdersToUpdate: any[] = await Order.find({ "products.listingId": null })
          .session(session)
          .lean();
        for (const order of legacyOrdersToUpdate) {
          const items = (order.products ?? []).map((item: any) => ({ ...item }));
          const itemIndexes: number[] = [];
          let changed = false;
          for (let index = 0; index < items.length; index += 1) {
            const item = items[index];
            if (item.listingId || String(item.sellerId ?? "") === String(storeId)) continue;
            const listing: any = listingByProduct.get(String(item.productId));
            let listingVariant: any = null;
            if (listing?.variants?.length) {
              const wanted = itemVariantIdentity(
                { hasVariants: true, variants: listing.variants },
                item,
              );
              listingVariant = listing.variants.find((variant: any) => String(variant.variantId) === String(wanted)) ?? null;
              if (!listingVariant) {
                item.legacyInventoryUntracked = true;
              }
            }
            item.sellerId = new mongoose.Types.ObjectId(storeId);
            item.sellerName = seller.businessName;
            if (listing && (!listing.variants?.length || listingVariant)) {
              item.listingId = listing._id;
              item.listingVariantId = listingVariant?.variantId ?? null;
              item.sellerSku = listing.sellerSku ?? listingVariant?.sku ?? null;
              item.legacyInventoryUntracked = false;
            } else {
              item.listingId = null;
              item.listingVariantId = null;
              item.legacyInventoryUntracked = true;
              migratedOrderStats.untrackedLines += 1;
            }
            item.inventoryDeducted = orderAlreadyDeducted(order, item);
            itemIndexes.push(index);
            changed = true;
            migratedOrderStats.lines += 1;
          }

          if (!changed) continue;
          const nextGroups: any[] = (order.sellerFulfillments ?? []).map((group: any) => ({ ...group }));
          if (itemIndexes.length > 0) {
            const sellerGroup = nextGroups.find((group) => String(group.sellerId) === String(storeId));
            if (!sellerGroup) {
              const sellerManagedCOD = isCashOnDelivery(order.paymentMethod);
              const legacyReadOnly = !sellerManagedCOD;
              const statusValue = String(order.orderStatus ?? "pending").toLowerCase();
              const paymentStatus = String(order.paymentStatus ?? "");
              const status = statusValue === "cancelled" ||
                ["cancelled", "failed"].includes(paymentStatus) ||
                (paymentStatus === "refunded" && !["delivered", "completed", "returned"].includes(statusValue))
                ? "cancelled"
                : statusValue === "delivered" || statusValue === "completed" || statusValue === "returned"
                  ? "delivered"
                  : statusValue === "shipped" || statusValue === "in transit"
                    ? "out_for_delivery"
                    : statusValue === "processing"
                      ? "preparing"
                      : statusValue === "confirmed"
                        ? "accepted"
                        : "awaiting_seller_confirmation";
              const codStatus = legacyReadOnly || status === "cancelled" ||
                ["cancelled", "failed"].includes(String(order.paymentStatus ?? ""))
                ? "not_collected"
                : order.paymentStatus === "paid" || order.paymentStatus === "refunded"
                  ? "collected"
                  : "cash_due";
              const subtotal = itemIndexes.reduce((sum, index) =>
                sum + (Number(items[index].price) || 0) * (Number(items[index].quantity) || 0),
              0);
              const allOrderItemsBelongToStore = itemIndexes.length === items.length;
              const storePaymentAmount = legacyReadOnly
                ? Math.max(0, subtotal)
                : allOrderItemsBelongToStore
                  ? Number(order.total) || subtotal
                  : subtotal;
              const orderPaymentStatus = String(order.paymentStatus ?? "pending");
              const validPaymentStatuses = new Set([
                "pending", "cod_pending", "partially_paid", "paid", "failed", "cancelled", "refunded",
              ]);
              const now = new Date();
              nextGroups.push({
                _id: new mongoose.Types.ObjectId(),
                sellerId: new mongoose.Types.ObjectId(storeId),
                sellerName: seller.businessName,
                itemIndexes,
                status,
                codStatus,
                subtotal,
                deliveryFee: !legacyReadOnly && allOrderItemsBelongToStore ? Number(order.shippingCost) || 0 : 0,
                codAmount: legacyReadOnly || codStatus === "not_collected"
                  ? 0
                  : allOrderItemsBelongToStore
                    ? Number(order.total) || subtotal
                    : subtotal,
                payment: {
                  method: String(order.paymentMethod ?? ""),
                  status: legacyReadOnly
                    ? validPaymentStatuses.has(orderPaymentStatus) ? orderPaymentStatus : "pending"
                    : codStatus === "collected"
                      ? "paid"
                      : status === "cancelled"
                        ? "cancelled"
                        : "cod_pending",
                  amount: storePaymentAmount,
                  currency: "XAF",
                  provider: legacyReadOnly ? order.paymentGateway ?? null : null,
                  providerReference: legacyReadOnly ? order.paymentReference ?? order.transaction_id ?? null : null,
                  paidAt: legacyReadOnly ? order.paidAt ?? null : codStatus === "collected" ? order.paidAt ?? null : null,
                  // Imported payments stay historical and cannot be paid out twice.
                  payout: { status: "not_applicable", payoutId: null },
                },
                deliveryEstimateDays: Number(seller.estimatedDeliveryDays) || 3,
                deliveryRegion: String(order.shippingAddress?.region ?? ""),
                deliveryInstructions: seller.deliveryInstructions ?? null,
                confirmationDeadline: !legacyReadOnly && status === "awaiting_seller_confirmation"
                  ? new Date(now.getTime() + 24 * 60 * 60 * 1000)
                  : null,
                legacyReadOnly,
                returnStatus: order.returnRequestedAt
                  ? "requested"
                  : order.refundStatus === "completed"
                    ? "refunded"
                    : "not_requested",
                codRefundedAt: order.refundedAt ?? null,
                createdAt: now,
                updatedAt: now,
              });
              migratedOrderStats.sellerFulfillments += 1;
              if (legacyReadOnly) migratedOrderStats.readOnlySellerFulfillments += 1;
            }
          }

          const update = await Order.updateOne(
            { _id: order._id },
            { $set: { products: items, sellerFulfillments: nextGroups } },
            { session },
          );
          if (update.matchedCount !== 1) {
            throw new Error(`Order migration could not update order ${order.orderNumber}; aborting transaction.`);
          }
          migratedOrderStats.orders += 1;
        }
      }
      Object.assign(report, {
        appliedProducts: appliedIds.size,
        migratedOrders: migratedOrderStats.orders,
        migratedOrderLines: migratedOrderStats.lines,
        untrackedLegacyOrderLines: migratedOrderStats.untrackedLines,
        createdSellerFulfillments: migratedOrderStats.sellerFulfillments,
        readOnlySellerFulfillments: migratedOrderStats.readOnlySellerFulfillments,
      });
    });
  } finally {
    await session.endSession();
  }

  console.log(JSON.stringify({
    ...report,
    appliedProducts: appliedIds.size,
    changedDuringAudit: changedDuringAudit.length,
    changedProductIds: changedDuringAudit,
  }, null, 2));
}

try {
  await main();
} finally {
  await mongoose.disconnect();
}
