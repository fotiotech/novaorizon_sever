import Collection from "../models/Collection.js";
import { resolveCollection } from "./content-resolve.js";

const TTL_MS = 30_000;
const cache = new Map<string, { ids: Set<string>; expires: number }>();

export function invalidatePromotionCollectionCache(): void {
  cache.clear();
}

async function collectionProductIds(collectionId: string, storeId?: string): Promise<Set<string>> {
  const key = `${storeId ?? "platform"}:${collectionId}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.ids;

  const ownerScope = storeId ? { storeId } : { storeId: { $exists: false } };
  const collection: any = await Collection.findOne({ _id: collectionId, ...ownerScope })
    .select("targetType")
    .lean();
  const ids = new Set<string>();
  if (collection?.targetType === "Product") {
    const items = await resolveCollection(collectionId, storeId ? { storeId } : {}, 2000);
    for (const item of items) {
      if (item?.contentType === "Product") ids.add(String(item._id));
    }
  }
  cache.set(key, { ids, expires: Date.now() + TTL_MS });
  return ids;
}

/** Attach current collection membership for synchronous scope evaluation. */
export async function attachPromotionCollectionMembership(promotions: any[]): Promise<any[]> {
  if (!Array.isArray(promotions) || promotions.length === 0) return promotions;

  const requested = new Map<string, { collectionId: string; storeId?: string }>();
  for (const promotion of promotions) {
    const storeId = promotion?.storeId ? String(promotion.storeId) : undefined;
    for (const rawId of promotion?.scope?.collectionIds ?? []) {
      const collectionId = String(rawId?._id ?? rawId);
      requested.set(`${storeId ?? "platform"}:${collectionId}`, { collectionId, storeId });
    }
  }
  if (requested.size === 0) return promotions;

  const sets = new Map<string, Set<string>>();
  await Promise.all([...requested].map(async ([key, entry]) => {
    sets.set(key, await collectionProductIds(entry.collectionId, entry.storeId));
  }));

  for (const promotion of promotions) {
    const storeId = promotion?.storeId ? String(promotion.storeId) : undefined;
    const ids = new Set<string>();
    for (const rawId of promotion?.scope?.collectionIds ?? []) {
      const collectionId = String(rawId?._id ?? rawId);
      for (const productId of sets.get(`${storeId ?? "platform"}:${collectionId}`) ?? []) ids.add(productId);
    }
    promotion._collectionProductIds = ids;
  }
  return promotions;
}
