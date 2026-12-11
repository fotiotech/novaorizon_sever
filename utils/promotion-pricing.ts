export interface RenderPromotion {
  _id: string;
  name: string;
  label: string;
  description: string | null;
  code: string | null;
  calculationType: string;
  discount: number | null;
  displayLabel?: string | null;
  buyQuantity?: number | null;
  getQuantity?: number | null;
  priority: number;
  startDate: string;
  endDate: string;
}

export interface RenderPricing {
  originalPrice: number;
  promotionalPrice: number;
  discount: number;
  appliedPromotionId: string | null;
}

function priceEffectFor(product: any, promotion: RenderPromotion): number {
  const base = Number(product?.price) || 0;
  if (base <= 0) return 0;
  const type = promotion.calculationType;
  const value = Number(promotion.discount ?? 0);
  if (!Number.isFinite(value) || value <= 0) return 0;

  if (type === "percentage") {
    return Math.min(base, Math.round((base * value) / 100));
  }
  if (type === "fixed" || type === "fixed_amount") {
    return Math.min(base, value);
  }
  return 0;
}

/** Best single-product price effect; cart-level stacking still wins at checkout. */
export function resolveRenderPricing(
  product: any,
  promotions: RenderPromotion[],
): RenderPricing {
  const originalPrice = Number(product?.price) || 0;
  let best = 0;
  let appliedPromotionId: string | null = null;

  for (const promotion of promotions) {
    const effect = priceEffectFor(product, promotion);
    if (effect > best) {
      best = effect;
      appliedPromotionId = promotion._id;
    }
  }

  const promotionalPrice =
    originalPrice > 0 ? Math.max(0, originalPrice - best) : originalPrice;

  return {
    originalPrice,
    promotionalPrice,
    discount: best,
    appliedPromotionId,
  };
}
