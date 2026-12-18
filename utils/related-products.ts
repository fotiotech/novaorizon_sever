import mongoose from "mongoose";

const HEX_24 = /^[a-f0-9]{24}$/i;

export interface NormalizedRelatedProduct {
  product: mongoose.Types.ObjectId;
  relationshipType: string;
}

export interface NormalizeRelatedProductsOptions {
  /** Product id that can never be selected as its own related product. */
  excludeId?: unknown;
  /** Additional product ids to omit (for example self or already-linked ids). */
  excludeIds?: unknown[];
}

function isObjectIdLike(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (value instanceof mongoose.Types.ObjectId) return true;
  const candidate = value as { _bsontype?: unknown; toHexString?: unknown };
  return (
    candidate._bsontype === "ObjectId" ||
    typeof candidate.toHexString === "function"
  );
}

/**
 * Resolve any historical related-product reference shape into a 24-hex id:
 * plain ids, `{ id }`, `{ _id }`, `{ product }`, `{ productId }` and nested
 * populated products such as `{ product: { _id, name } }`.
 */
function toObjectIdHex(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return HEX_24.test(trimmed) ? trimmed.toLowerCase() : null;
  }
  if (isObjectIdLike(value)) {
    try {
      const candidate = value as { toHexString?: () => string };
      const hex =
        typeof candidate.toHexString === "function"
          ? candidate.toHexString()
          : String(value);
      return HEX_24.test(hex) ? hex.toLowerCase() : null;
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hex = toObjectIdHex(entry, depth + 1);
      if (hex) return hex;
    }
    return null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["id", "_id", "product", "productId", "product_id"]) {
      const hex = toObjectIdHex(record[key], depth + 1);
      if (hex) return hex;
    }
  }
  return null;
}

function normalizeRelationshipType(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).trim();
  }
  return "";
}

/**
 * Normalize related products sent by the web and mobile product forms into
 * the Product schema shape: `{ product: ObjectId, relationshipType }`.
 *
 * Accepts `{ id, relationshipType }` (web picker), `{ id, name,
 * relationshipType }` (mobile picker), populated/nested references
 * (`{ product: ObjectId | { _id, id } | string }`), `{ productId }` and plain
 * id strings. Invalid ids are dropped, duplicates keep their first occurrence
 * and `relationshipType` is trimmed.
 */
export function normalizeRelatedProducts(
  value: unknown,
  options: NormalizeRelatedProductsOptions = {},
): NormalizedRelatedProduct[] {
  if (!Array.isArray(value)) return [];

  const excluded = new Set<string>();
  const addExcluded = (raw: unknown) => {
    const hex = toObjectIdHex(raw);
    if (hex) excluded.add(hex);
  };
  addExcluded(options?.excludeId);
  for (const raw of options?.excludeIds ?? []) addExcluded(raw);

  const seen = new Set<string>();
  const normalized: NormalizedRelatedProduct[] = [];
  for (const item of value) {
    const hex = toObjectIdHex(item);
    if (!hex || excluded.has(hex) || seen.has(hex)) continue;
    seen.add(hex);

    let relationshipType = "";
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      !isObjectIdLike(item)
    ) {
      relationshipType = normalizeRelationshipType(
        (item as Record<string, unknown>).relationshipType,
      );
    }

    normalized.push({
      product: new mongoose.Types.ObjectId(hex),
      relationshipType,
    });
  }
  return normalized;
}
