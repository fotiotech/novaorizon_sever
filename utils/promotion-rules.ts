/** Shared rule and eligible-item matching used by storefronts and checkout. */

export type PromotionRuleOperator =
  | "$eq" | "$ne" | "$gt" | "$gte" | "$lt" | "$lte"
  | "$in" | "$nin" | "$contains" | "$exists";

export interface PromotionRule {
  field: string;
  operator: PromotionRuleOperator | string;
  value?: any;
}

function readPath(source: any, path: string): any {
  if (!source) return undefined;
  return path.split(".").reduce((value: any, key) => {
    if (value == null) return undefined;
    return value instanceof Map ? value.get(key) : value[key];
  }, source);
}

function property(promotion: any, key: string): any {
  const values = promotion?.propertyValues;
  return values instanceof Map ? values.get(key) : values?.[key];
}

function legacyDiscountContext(promotion: any): Record<string, any> {
  const calculationType = promotion?.promotionType?.calculationType;
  const legacyType: Record<string, string> = {
    percentage: "percentage",
    fixed_amount: "fixed",
    buy_x_get_y: "bogo",
    free_shipping: "free_shipping",
    bundle_discount: "bundle",
  };
  const discountValue = calculationType === "percentage"
    ? property(promotion, "percentage")
    : calculationType === "fixed_amount"
      ? property(promotion, "amount")
      : calculationType === "bundle_discount"
        ? property(promotion, "discountAmount")
        : undefined;
  return {
    type: legacyType[calculationType] ?? calculationType,
    name: promotion?.displayLabel ?? promotion?.name,
    discountValue,
    buyQuantity: property(promotion, "buyQuantity"),
    getQuantity: property(promotion, "getQuantity"),
    bundleQuantity: property(promotion, "bundleQuantity"),
  };
}

function readPromotionRuleValue(promotion: any, field: string): { found: boolean; value: any } {
  const normalizedField = field === "type" || field === "calculationType"
    ? "promotionType.calculationType"
    : field;
  const value = readPath(promotion, normalizedField);
  return { found: value !== undefined, value };
}

function readRuleValue(
  field: string,
  product: any,
  context: { promotion?: any; legacyOffer?: any },
): { found: boolean; value: any } {
  if (field.startsWith("offer.")) {
    const legacy = context.legacyOffer ?? legacyDiscountContext(context.promotion);
    const value = readPath(legacy, field.slice("offer.".length));
    return { found: value !== undefined, value };
  }
  if (field.startsWith("promotion.")) {
    return readPromotionRuleValue(context.promotion, field.slice("promotion.".length));
  }

  const direct = readPath(product, field);
  if (direct !== undefined) return { found: true, value: direct };
  if (field.startsWith("attributes.")) {
    const value = readPath(product, field.slice("attributes.".length));
    return { found: value !== undefined, value };
  }
  const attribute = readPath(product, `attributes.${field}`);
  return { found: attribute !== undefined, value: attribute };
}

function toComparable(value: any): any {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const asNumber = Number(value);
    if (value.trim() !== "" && Number.isFinite(asNumber)) return asNumber;
    const asDate = Date.parse(value);
    if (Number.isFinite(asDate) && /^\d{4}-\d{2}-\d{2}/.test(value)) return asDate;
  }
  return value;
}

function toArray(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(",").map((part) => part.trim()).filter(Boolean);
  return value == null ? [] : [value];
}

export function matchesPromotionRules(
  product: any,
  rules: PromotionRule[] | undefined,
  match: "all" | "any" = "all",
  context: { promotion?: any; offer?: any } = {},
): boolean {
  const list = Array.isArray(rules) ? rules.filter((rule) => rule?.field) : [];
  if (list.length === 0) return true;
  const results = list.map((rule) => {
    const operator = String(rule.operator ?? "$eq");
    const expected = rule.value;
    const { found, value } = readRuleValue(String(rule.field), product, {
      promotion: context.promotion,
      legacyOffer: context.offer,
    });
    switch (operator) {
      case "$exists": return found === (expected === true || expected === "true");
      case "$eq": return found && String(value) === String(expected);
      case "$ne": return !found || String(value) !== String(expected);
      case "$in": return found && toArray(expected).some((entry) => String(entry) === String(value));
      case "$nin": return !found || !toArray(expected).some((entry) => String(entry) === String(value));
      case "$contains":
        if (!found) return false;
        if (Array.isArray(value)) return value.some((entry) => String(entry) === String(expected));
        return String(value).toLowerCase().includes(String(expected).toLowerCase());
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        if (!found) return false;
        const actualValue = toComparable(value);
        const expectedValue = toComparable(expected);
        if (operator === "$gt") return actualValue > expectedValue;
        if (operator === "$gte") return actualValue >= expectedValue;
        if (operator === "$lt") return actualValue < expectedValue;
        return actualValue <= expectedValue;
      }
      default: return false;
    }
  });
  return match === "any" ? results.some(Boolean) : results.every(Boolean);
}

function hasTargets(scope: any): boolean {
  return ["productIds", "categoryIds", "brandIds", "collectionIds"].some(
    (key) => (scope?.[key]?.length ?? 0) > 0,
  );
}

function matchesSelectedEligibility(product: any, scope: any, promotion: any): boolean {
  const id = String(product?._id);
  const manual =
    toArray(scope?.productIds).some((raw) => String(raw?._id ?? raw) === id) ||
    toArray(scope?.categoryIds).some((raw) => String(raw?._id ?? raw) === String(product?.categoryId?._id ?? product?.categoryId)) ||
    toArray(scope?.brandIds).some((raw) => String(raw?._id ?? raw) === String(product?.brand?._id ?? product?.brand)) ||
    (scope?._collectionProductIds instanceof Set && scope._collectionProductIds.has(id));
  if (manual) return true;
  const rules = Array.isArray(scope?.rules) ? scope.rules.filter((rule: any) => rule?.field) : [];
  return rules.length > 0 && matchesPromotionRules(
    product,
    rules,
    scope?.match === "any" ? "any" : "all",
    { promotion },
  );
}

/** Compatibility export for old callers while Offer documents are migrated. */
export function matchesOfferEligibility(product: any, offer: any): boolean {
  const scope = {
    ...offer?.eligibility,
    productIds: offer?.eligibility?.productIds ?? offer?.conditions?.eligibleProducts ?? [],
    excludeProductIds: [],
    _collectionProductIds: offer?._collectionProductIds,
  };
  if (!hasTargets(scope) && !(scope.rules?.length)) return true;
  return matchesSelectedEligibility(product, scope, null);
}

/** Explicit target methods are OR-ed with the rule group; exclusions always win. */
export function promotionMatchesProduct(product: any, promotion: any, legacyOffer?: any): boolean {
  const scope = promotion?.scope ?? {};
  const id = String(product?._id);
  if (toArray(scope.excludeProductIds).some((raw) => String(raw?._id ?? raw) === id)) return false;

  // Temporary read bridge for promotions until the migration is applied.
  if (legacyOffer && (hasTargets(legacyOffer.eligibility) || legacyOffer.eligibility?.rules?.length)) {
    return matchesOfferEligibility(product, legacyOffer);
  }

  const appliesTo = scope.appliesTo ?? "all";
  if (appliesTo === "all" && !hasTargets(scope) && !(scope.rules?.length)) return true;
  if (appliesTo === "products" && !scope.productIds?.length) return false;
  if (appliesTo === "categories" && !scope.categoryIds?.length) return false;
  if (appliesTo === "brands" && !scope.brandIds?.length) return false;
  if (appliesTo === "rules" && !scope.rules?.length) return false;
  return matchesSelectedEligibility(product, scope, promotion);
}
