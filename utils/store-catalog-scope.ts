import mongoose from "mongoose";
import Product from "../models/Product.js";
import SellerListing from "../models/SellerListing.js";

/** Product IDs created by a store or actively listed by it. */
export async function getStoreCatalogProductIds(
  storeId: string | mongoose.Types.ObjectId,
): Promise<mongoose.Types.ObjectId[]> {
  const ownerId = new mongoose.Types.ObjectId(String(storeId));
  const [createdIds, listedIds] = await Promise.all([
    Product.distinct("_id", {
      createdBySellerId: ownerId,
      status: "active",
    }),
    SellerListing.distinct("productId", {
      sellerId: ownerId,
      isActive: true,
    }),
  ]);
  const ids = [...createdIds, ...listedIds].filter((id) =>
    mongoose.Types.ObjectId.isValid(String(id)),
  );
  if (ids.length === 0) return [];
  const activeIds = await Product.distinct("_id", {
    _id: { $in: ids },
    status: "active",
  });
  return activeIds as mongoose.Types.ObjectId[];
}

export async function getStoreProductIdSet(
  storeId: string | mongoose.Types.ObjectId,
): Promise<Set<string>> {
  const ids = await getStoreCatalogProductIds(storeId);
  return new Set(ids.map(String));
}

export async function assertStoreCatalogProducts(
  storeId: string | mongoose.Types.ObjectId,
  rawIds: unknown,
  fieldName = "products",
): Promise<mongoose.Types.ObjectId[]> {
  const ids = Array.isArray(rawIds)
    ? [...new Set(rawIds.map((id) => String(id).trim()))]
    : [];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new Error(`One or more ${fieldName} are invalid.`);
  }
  const allowed = await getStoreProductIdSet(storeId);
  if (ids.some((id) => !allowed.has(id))) {
    throw new Error(`Only active products created by or listed in this store can be selected.`);
  }
  return ids.map((id) => new mongoose.Types.ObjectId(id));
}
