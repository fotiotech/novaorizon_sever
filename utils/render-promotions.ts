import Promotion from "../models/Promotion.js";
import Product from "../models/Product.js";
import { promotionMatchesProduct } from "./promotion-rules.js";
import { attachPromotionCollectionMembership } from "./promotion-membership.js";
import {
  resolveRenderPricing,
  type RenderPromotion,
  type RenderPricing,
} from "./promotion-pricing.js";

export { resolveRenderPricing };
export type { RenderPromotion, RenderPricing };

/** Small in-process cache; promotion and collection writes invalidate it. */
const CACHE_TTL_MS = 30_000;
let cache: { at: number; promotions: any[] } | null = null;

export function invalidateRenderPromotionCache(): void {
  cache = null;
}

function property(promotion: any, key: string): any {
  const values = promotion?.propertyValues;
  return values instanceof Map ? values.get(key) : values?.[key];
}

function discountValue(promotion: any): number | null {
  const type = promotion?.promotionType?.calculationType;
  const key = type === "percentage"
    ? "percentage"
    : type === "fixed_amount"
      ? "amount"
      : type === "bundle_discount"
        ? "discountAmount"
        : null;
  if (!key) return null;
  const value = Number(property(promotion, key));
  return Number.isFinite(value) ? value : null;
}

function summarise(promotions: any[], product: any): RenderPromotion[] {
  return promotions
    .filter((promotion) => promotionMatchesProduct(product, promotion))
    .map((promotion) => ({
      _id: String(promotion._id),
      name: promotion.name,
      label: promotion.displayLabel ?? promotion.name,
      displayLabel: promotion.displayLabel ?? null,
      description: promotion.description ?? null,
      code: promotion.code ?? null,
      calculationType: promotion.promotionType?.calculationType ?? "percentage",
      discount: discountValue(promotion),
      buyQuantity: Number(property(promotion, "buyQuantity")) || null,
      getQuantity: Number(property(promotion, "getQuantity")) || null,
      priority: promotion.priority ?? 0,
      startDate: promotion.startDate ? new Date(promotion.startDate).toISOString() : "",
      endDate: promotion.endDate ? new Date(promotion.endDate).toISOString() : "",
    }));
}

export async function resolveRenderPromotionsForProducts(
  products: any[],
): Promise<Map<string, RenderPromotion[]>> {
  const map = new Map<string, RenderPromotion[]>();
  if (!Array.isArray(products) || products.length === 0) return map;

  if (!cache || Date.now() - cache.at > CACHE_TTL_MS) {
    const now = new Date();
    const promotions: any[] = await Promotion.find({
      isActive: true,
      storeId: { $exists: false },
      startDate: { $lte: now },
      endDate: { $gte: now },
    })
      .sort({ priority: -1, createdAt: -1 })
      .lean();
    await attachPromotionCollectionMembership(promotions);
    cache = { at: Date.now(), promotions };
  }

  for (const product of products) {
    map.set(String(product._id), summarise(cache.promotions, product));
  }
  return map;
}

export async function resolveRenderPromotions(product: any): Promise<RenderPromotion[]> {
  const map = await resolveRenderPromotionsForProducts([product]);
  return map.get(String(product._id)) ?? [];
}

export async function decorateItemsWithPromotions(
  items: any[],
  options: { showBadge?: boolean } = {},
): Promise<any[]> {
  if (!Array.isArray(items) || items.length === 0) return items;
  const productIds = [...new Set(items
    .filter((item) => item?.contentType === "Product" && item?._id)
    .map((item) => String(item._id)))];
  if (productIds.length === 0) return items;

  const products: any[] = await Product.find({ _id: { $in: productIds } })
    .select("-embedding -embeddingText -embeddingModel")
    .lean();
  const promotionMap = await resolveRenderPromotionsForProducts(products);
  return items.map((item) => {
    const promotions = promotionMap.get(String(item._id)) ?? [];
    if (promotions.length === 0) return item;
    const pricing = resolveRenderPricing(item, promotions);
    return {
      ...item,
      promotions: options.showBadge === false ? [] : promotions,
      badge: options.showBadge === false ? item.badge : (item.badge ?? promotions[0].label),
      pricing,
    };
  });
}
