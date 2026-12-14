/**
 * Pure inventory-stock helpers shared by the admin inventory API and its unit
 * tests. No database access in this module.
 *
 * Stock model (matches checkout stock accounting in utils/inventory.ts):
 *  - Canonical product stock lives either in `product.quantity` (single pool)
 *    or per variant in `product.variants[].quantity` when `hasVariants`.
 *  - Seller offers keep their own stock on `SellerListing` (`quantity` or
 *    `variants[].quantity`), with `reserved` units protected.
 *  - Admin inventory reports both sides and derives a combined view:
 *      stockQuantity    = platform on-hand + active offers' on-hand
 *      availableQuantity= platform available + active offers' available
 *      stockStatus      = based on availableQuantity vs lowStockThreshold
 */

export type InventoryStockStatus = "in_stock" | "low_stock" | "out_of_stock";

export interface InventoryVariantRow {
  variantId: string;
  sku: string;
  label: string;
  quantity: number;
  reserved: number;
  available: number;
}

export interface InventoryListingVariantRow {
  variantId: string;
  sku: string;
  label: string;
  quantity: number;
  reserved: number;
  available: number;
  isActive: boolean;
}

export interface InventoryListingRow {
  listingId: string;
  sellerId: string;
  sellerName: string;
  sellerSku: string;
  isActive: boolean;
  hasVariants: boolean;
  quantity: number;
  reserved: number;
  available: number;
  variants: InventoryListingVariantRow[];
  updatedAt?: string;
}

export interface InventoryItem {
  _id: string;
  product_id: string;
  productName: string;
  sku: string;
  stockQuantity: number;
  availableQuantity: number;
  lowStockThreshold: number;
  stockStatus: InventoryStockStatus;
  lastUpdated: string;
  hasVariants: boolean;
  platformStock: number;
  platformAvailable: number;
  variants: InventoryVariantRow[];
  listings: InventoryListingRow[];
  listingCount: number;
  activeListingCount: number;
  listingStock: number;
  listingAvailable: number;
}

export interface InventoryLowStockAlert {
  _id: string;
  name: string;
  sku: string;
  quantity: number;
  lowStockThreshold: number;
  stockStatus: InventoryStockStatus;
}

function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function parseNonNegativeInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
  return n;
}

export function stockStatusFor(
  available: number,
  threshold: number,
): InventoryStockStatus {
  if (available <= 0) return "out_of_stock";
  if (available <= threshold) return "low_stock";
  return "in_stock";
}

export function variantRowLabel(
  product: any,
  variant: any,
  index: number,
): string {
  const themes: string[] = Array.isArray(product?.variantThemes)
    ? product.variantThemes.map(String)
    : [];
  const parts: string[] = [];
  for (const key of themes) {
    const value = variant?.[key] ?? variant?.attributes?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      parts.push(`${key}: ${value}`);
    }
  }
  if (parts.length) return parts.join(" · ");
  const fallback = variant?.sku ?? variant?.variantId ?? variant?._id;
  return fallback ? String(fallback) : `Variant ${index + 1}`;
}

export function computeProductPlatformStock(product: any): {
  hasVariants: boolean;
  variants: InventoryVariantRow[];
  platformStock: number;
  platformAvailable: number;
} {
  const rawVariants: any[] =
    product?.hasVariants === true && Array.isArray(product?.variants)
      ? product.variants
      : [];
  const hasVariants = rawVariants.length > 0;
  if (!hasVariants) {
    const quantity = toInt(product?.quantity);
    const reserved = toInt(product?.reserved);
    return {
      hasVariants: false,
      variants: [],
      platformStock: quantity,
      platformAvailable: Math.max(0, quantity - reserved),
    };
  }
  const variants = rawVariants.map((variant, index) => {
    const quantity = toInt(variant?.quantity);
    const reserved = toInt(variant?.reserved);
    return {
      variantId: String(variant?.variantId ?? variant?._id ?? variant?.sku ?? ""),
      sku: String(variant?.sku ?? ""),
      label: variantRowLabel(product, variant, index),
      quantity,
      reserved,
      available: Math.max(0, quantity - reserved),
    };
  });
  return {
    hasVariants: true,
    variants,
    platformStock: variants.reduce((sum, row) => sum + row.quantity, 0),
    platformAvailable: variants.reduce((sum, row) => sum + row.available, 0),
  };
}

export function buildInventoryItem(
  product: any,
  listingDocs: any[] = [],
): InventoryItem {
  const platform = computeProductPlatformStock(product);
  const variantLookup = new Map<string, InventoryVariantRow>();
  for (const row of platform.variants) {
    variantLookup.set(row.variantId, row);
    if (row.sku) variantLookup.set(row.sku, row);
  }

  const listings: InventoryListingRow[] = listingDocs.map((listing) => {
    const seller = listing?.sellerId;
    const sellerId =
      seller && typeof seller === "object"
        ? String(seller._id ?? seller.id ?? "")
        : String(seller ?? "");
    const sellerName =
      seller && typeof seller === "object"
        ? String(seller.businessName ?? seller.name ?? "Unknown store")
        : "Unknown store";
    const isActive = listing?.isActive !== false;
    const rawVariants: any[] = Array.isArray(listing?.variants)
      ? listing.variants
      : [];
    const variants: InventoryListingVariantRow[] = rawVariants.map(
      (variant, index) => {
        const variantId = String(variant?.variantId ?? "");
        const matched =
          variantLookup.get(variantId) ??
          (variant?.sku ? variantLookup.get(String(variant.sku)) : undefined);
        const quantity = toInt(variant?.quantity);
        const reserved = toInt(variant?.reserved);
        return {
          variantId,
          sku: String(variant?.sku ?? matched?.sku ?? ""),
          label: matched?.label ?? (variant?.sku || variantId || `Variant ${index + 1}`),
          quantity,
          reserved,
          available: Math.max(0, quantity - reserved),
          isActive: variant?.isActive !== false,
        };
      },
    );
    const hasVariants = variants.length > 0;
    let quantity: number;
    let reserved: number;
    let available: number;
    if (hasVariants) {
      const activeVariants = variants.filter((variant) => variant.isActive);
      quantity = activeVariants.reduce((sum, row) => sum + row.quantity, 0);
      reserved = activeVariants.reduce((sum, row) => sum + row.reserved, 0);
      available = isActive
        ? activeVariants.reduce((sum, row) => sum + row.available, 0)
        : 0;
    } else {
      quantity = toInt(listing?.quantity);
      reserved = toInt(listing?.reserved);
      available = isActive ? Math.max(0, quantity - reserved) : 0;
    }
    const updatedAt = listing?.updatedAt
      ? new Date(listing.updatedAt).toISOString()
      : undefined;
    return {
      listingId: String(listing?._id ?? ""),
      sellerId,
      sellerName,
      sellerSku: String(listing?.sellerSku ?? ""),
      isActive,
      hasVariants,
      quantity,
      reserved,
      available,
      variants,
      updatedAt,
    };
  });

  const activeListings = listings.filter((listing) => listing.isActive);
  const listingStock = activeListings.reduce(
    (sum, listing) => sum + listing.quantity,
    0,
  );
  const listingAvailable = activeListings.reduce(
    (sum, listing) => sum + listing.available,
    0,
  );
  const stockQuantity = platform.platformStock + listingStock;
  const availableQuantity = platform.platformAvailable + listingAvailable;
  const lowStockThreshold = toInt(product?.lowStockThreshold, 10);
  const timestamps = [
    product?.updatedAt ? new Date(product.updatedAt).getTime() : 0,
    ...listings.map((listing) =>
      listing.updatedAt ? new Date(listing.updatedAt).getTime() : 0,
    ),
  ].filter((value) => Number.isFinite(value) && value > 0);
  const lastUpdated = timestamps.length
    ? new Date(Math.max(...timestamps)).toISOString()
    : new Date().toISOString();

  return {
    _id: String(product?._id ?? ""),
    product_id: String(product?._id ?? ""),
    productName: String(product?.name ?? ""),
    sku: String(product?.sku ?? ""),
    stockQuantity,
    availableQuantity,
    lowStockThreshold,
    stockStatus: stockStatusFor(availableQuantity, lowStockThreshold),
    lastUpdated,
    hasVariants: platform.hasVariants,
    platformStock: platform.platformStock,
    platformAvailable: platform.platformAvailable,
    variants: platform.variants,
    listings,
    listingCount: listings.length,
    activeListingCount: activeListings.length,
    listingStock,
    listingAvailable,
  };
}

/* -------------------------------------------------------------------------- */
/* Update planning                                                            */
/* -------------------------------------------------------------------------- */

export interface InventoryUpdatePlan {
  errors: Record<string, string[]>;
  lowStockThreshold?: number;
  /** Only for non-variant products. */
  productQuantity?: number;
  /** variantId -> new quantity (canonical product variants). */
  variantQuantities?: Array<{ variantId: string; quantity: number; index: number }>;
  listingUpdates?: Array<{
    listingId: string;
    quantity?: number;
    variants?: Array<{ variantId: string; quantity: number; index: number }>;
  }>;
}

export function planInventoryUpdate(
  product: any,
  listingDocs: any[],
  body: any,
): InventoryUpdatePlan {
  const errors: Record<string, string[]> = {};
  const plan: InventoryUpdatePlan = { errors };
  const input = body && typeof body === "object" ? body : {};
  const productVariants: any[] =
    product?.hasVariants === true && Array.isArray(product?.variants)
      ? product.variants
      : [];
  const hasVariants = productVariants.length > 0;

  if (input.lowStockThreshold !== undefined) {
    const threshold = parseNonNegativeInt(input.lowStockThreshold);
    if (threshold === null) {
      errors.lowStockThreshold = [
        "Low-stock threshold must be a non-negative whole number.",
      ];
    } else {
      plan.lowStockThreshold = threshold;
    }
  }

  if (hasVariants) {
    if (input.quantity !== undefined) {
      errors.quantity = [
        "This product has variants. Update variant quantities instead.",
      ];
    }
    if (input.variants !== undefined) {
      if (!Array.isArray(input.variants) || input.variants.length === 0) {
        errors.variants = ["Provide at least one variant quantity."];
      } else {
        const seen = new Set<number>();
        const updates: Array<{
          variantId: string;
          quantity: number;
          index: number;
        }> = [];
        for (const entry of input.variants) {
          const ref = String(entry?.variantId ?? entry?._id ?? entry?.sku ?? "");
          const index = productVariants.findIndex(
            (variant: any) =>
              String(variant?.variantId ?? "") === ref ||
              String(variant?._id ?? "") === ref ||
              String(variant?.sku ?? "") === ref,
          );
          if (index < 0 || !ref) {
            errors.variants = ["One or more variants do not belong to this product."];
            break;
          }
          if (seen.has(index)) {
            errors.variants = ["Each variant can only be updated once."];
            break;
          }
          seen.add(index);
          const quantity = parseNonNegativeInt(entry?.quantity);
          const reserved = toInt(productVariants[index]?.reserved);
          if (quantity === null) {
            errors.variants = [
              "Variant quantities must be non-negative whole numbers.",
            ];
            break;
          }
          if (quantity < reserved) {
            errors.variants = [
              `Variant stock cannot be lower than its reserved units (${reserved}).`,
            ];
            break;
          }
          updates.push({
            variantId: String(
              productVariants[index]?.variantId ??
                productVariants[index]?._id ??
                ref,
            ),
            quantity,
            index,
          });
        }
        if (!errors.variants && updates.length) {
          plan.variantQuantities = updates;
        }
      }
    }
  } else {
    if (input.variants !== undefined) {
      errors.variants = ["This product does not have variants."];
    }
    if (input.quantity !== undefined) {
      const quantity = parseNonNegativeInt(input.quantity);
      if (quantity === null) {
        errors.quantity = ["Quantity must be a non-negative whole number."];
      } else {
        plan.productQuantity = quantity;
      }
    }
  }

  if (input.listings !== undefined) {
    if (!Array.isArray(input.listings)) {
      errors.listings = ["Listings must be an array."];
    } else {
      const byId = new Map<string, any>(
        listingDocs.map((listing) => [String(listing?._id ?? ""), listing]),
      );
      const seenListings = new Set<string>();
      const updates: NonNullable<InventoryUpdatePlan["listingUpdates"]> = [];
      for (const entry of input.listings) {
        const listingId = String(entry?.listingId ?? "");
        const listing = byId.get(listingId);
        if (!listingId || !listing) {
          errors.listings = ["One or more offers do not belong to this product."];
          break;
        }
        if (seenListings.has(listingId)) {
          errors.listings = ["Each offer can only be updated once."];
          break;
        }
        seenListings.add(listingId);
        const rawVariants: any[] = Array.isArray(listing?.variants)
          ? listing.variants
          : [];
        if (rawVariants.length > 0) {
          if (entry?.quantity !== undefined) {
            errors.listings = [
              "Variant offers must be updated per variant, not by total quantity.",
            ];
            break;
          }
          if (!Array.isArray(entry?.variants) || entry.variants.length === 0) {
            errors.listings = [
              "Provide at least one variant quantity for each variant offer.",
            ];
            break;
          }
          const seen = new Set<number>();
          const variantUpdates: Array<{
            variantId: string;
            quantity: number;
            index: number;
          }> = [];
          for (const variantEntry of entry.variants) {
            const ref = String(
              variantEntry?.variantId ?? variantEntry?._id ?? "",
            );
            const index = rawVariants.findIndex(
              (variant: any) =>
                String(variant?.variantId ?? "") === ref ||
                String(variant?._id ?? "") === ref,
            );
            if (index < 0 || !ref) {
              errors.listings = [
                "One or more offer variants do not belong to this offer.",
              ];
              break;
            }
            if (seen.has(index)) {
              errors.listings = ["Each offer variant can only be updated once."];
              break;
            }
            seen.add(index);
            const quantity = parseNonNegativeInt(variantEntry?.quantity);
            const reserved = toInt(rawVariants[index]?.reserved);
            if (quantity === null) {
              errors.listings = [
                "Offer variant quantities must be non-negative whole numbers.",
              ];
              break;
            }
            if (quantity < reserved) {
              errors.listings = [
                `Offer variant stock cannot be lower than its reserved units (${reserved}).`,
              ];
              break;
            }
            variantUpdates.push({
              variantId: String(
                rawVariants[index]?.variantId ?? rawVariants[index]?._id ?? ref,
              ),
              quantity,
              index,
            });
          }
          if (errors.listings) break;
          updates.push({ listingId, variants: variantUpdates });
        } else {
          if (entry?.variants !== undefined) {
            errors.listings = ["This offer does not have variants."];
            break;
          }
          const quantity = parseNonNegativeInt(entry?.quantity);
          const reserved = toInt(listing?.reserved);
          if (quantity === null) {
            errors.listings = [
              "Offer quantities must be non-negative whole numbers.",
            ];
            break;
          }
          if (quantity < reserved) {
            errors.listings = [
              `Offer stock cannot be lower than its reserved units (${reserved}).`,
            ];
            break;
          }
          updates.push({ listingId, quantity });
        }
      }
      if (!errors.listings && updates.length) {
        plan.listingUpdates = updates;
      }
    }
  }

  return plan;
}

export function summarizeInventory(items: InventoryItem[]): {
  stats: Record<
    InventoryStockStatus,
    { count: number; totalStock: number; totalAvailable: number }
  >;
  lowStockAlerts: InventoryLowStockAlert[];
} {
  const stats: Record<
    InventoryStockStatus,
    { count: number; totalStock: number; totalAvailable: number }
  > = {
    in_stock: { count: 0, totalStock: 0, totalAvailable: 0 },
    low_stock: { count: 0, totalStock: 0, totalAvailable: 0 },
    out_of_stock: { count: 0, totalStock: 0, totalAvailable: 0 },
  };
  for (const item of items) {
    const bucket = stats[item.stockStatus];
    bucket.count += 1;
    bucket.totalStock += item.stockQuantity;
    bucket.totalAvailable += item.availableQuantity;
  }
  const lowStockAlerts = items
    .filter((item) => item.stockStatus !== "in_stock")
    .sort((a, b) => a.availableQuantity - b.availableQuantity)
    .slice(0, 5)
    .map((item) => ({
      _id: item.product_id,
      name: item.productName,
      sku: item.sku,
      quantity: item.availableQuantity,
      lowStockThreshold: item.lowStockThreshold,
      stockStatus: item.stockStatus,
    }));
  return { stats, lowStockAlerts };
}
