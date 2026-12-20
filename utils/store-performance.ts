import mongoose from "mongoose";
import Order from "../models/Order.js";
import SellerListing from "../models/SellerListing.js";

/**
 * Public, factual store performance summary shown on store profile cards and
 * the full store profile. It only reports values backed by existing records
 * (ratings, reviews, followers, delivered fulfillments, active products and
 * membership date); no synthetic scores are calculated.
 */
export interface StorePerformanceSummary {
  ratingAverage: number;
  ratingCount: number;
  followers: number;
  completedOrders: number;
  cancelledOrders: number;
  activeProducts: number;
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
    completedOrders: 0,
    cancelledOrders: 0,
    activeProducts: 0,
    memberSince:
      created && !Number.isNaN(created.getTime()) ? created.toISOString() : null,
  };
}

export async function loadStorePerformance(
  stores: StoreLikeForPerformance[],
): Promise<Map<string, StorePerformanceSummary>> {
  const result = new Map<string, StorePerformanceSummary>();
  const unique = new Map<string, StoreLikeForPerformance>();
  for (const store of stores ?? []) {
    const id = String(store?._id ?? "");
    if (!id || unique.has(id)) continue;
    unique.set(id, store);
    result.set(id, emptyPerformance(store));
  }
  if (unique.size === 0) return result;

  const ids = [...unique.keys()]
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (ids.length === 0) return result;

  const [orderStats, productStats] = await Promise.all([
    Order.aggregate([
      { $match: { "sellerFulfillments.sellerId": { $in: ids } } },
      { $unwind: "$sellerFulfillments" },
      { $match: { "sellerFulfillments.sellerId": { $in: ids } } },
      {
        $group: {
          _id: "$sellerFulfillments.sellerId",
          delivered: {
            $sum: { $cond: [{ $eq: ["$sellerFulfillments.status", "delivered"] }, 1, 0] },
          },
          cancelled: {
            $sum: { $cond: [{ $eq: ["$sellerFulfillments.status", "cancelled"] }, 1, 0] },
          },
        },
      },
    ]),
    SellerListing.aggregate([
      { $match: { sellerId: { $in: ids }, isActive: true } },
      {
        $group: {
          _id: "$sellerId",
          products: { $addToSet: "$productId" },
        },
      },
      { $project: { activeProducts: { $size: "$products" } } },
    ]),
  ]);

  for (const row of orderStats as any[]) {
    const key = String(row._id ?? "");
    const summary = result.get(key);
    if (!summary) continue;
    summary.completedOrders = Math.max(0, Number(row.delivered) || 0);
    summary.cancelledOrders = Math.max(0, Number(row.cancelled) || 0);
  }
  for (const row of productStats as any[]) {
    const key = String(row._id ?? "");
    const summary = result.get(key);
    if (!summary) continue;
    summary.activeProducts = Math.max(0, Number(row.activeProducts) || 0);
  }
  return result;
}
