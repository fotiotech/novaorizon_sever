/**
 * Public store performance summary shown on product-detail store profile cards
 * and the full store profile. It is limited to the store's rating and
 * followers plus its membership date, all backed by existing store fields.
 */
export interface StorePerformanceSummary {
  ratingAverage: number;
  ratingCount: number;
  followers: number;
  memberSince: string | null;
}

type StoreLikeForPerformance = {
  _id?: unknown;
  ratingAverage?: number | null;
  ratingCount?: number | null;
  followerCount?: number | null;
  createdAt?: Date | string | null;
};

function emptyPerformance(store?: StoreLikeForPerformance | null): StorePerformanceSummary {
  const created = store?.createdAt ? new Date(store.createdAt) : null;
  return {
    ratingAverage: Number(store?.ratingAverage) || 0,
    ratingCount: Math.max(0, Number(store?.ratingCount) || 0),
    followers: Math.max(0, Number(store?.followerCount) || 0),
    memberSince:
      created && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
  };
}

export async function loadStorePerformance(
  stores: StoreLikeForPerformance[],
): Promise<Map<string, StorePerformanceSummary>> {
  const result = new Map<string, StorePerformanceSummary>();
  for (const store of stores ?? []) {
    const id = String(store?._id ?? "");
    if (!id || result.has(id)) continue;
    result.set(id, emptyPerformance(store));
  }
  return result;
}
