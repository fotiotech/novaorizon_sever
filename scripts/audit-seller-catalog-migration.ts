import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Seller from "../models/Seller.js";
import SellerListing from "../models/SellerListing.js";
import User from "../models/User.js";

const storeId = process.argv[2];
const expectedOwnerId = process.argv[3];
if (!mongoose.Types.ObjectId.isValid(storeId ?? "")) {
  throw new Error("Usage: pnpm exec tsx scripts/audit-seller-catalog-migration.ts <storeId> <adminUserId>");
}
if (!mongoose.Types.ObjectId.isValid(expectedOwnerId ?? "")) {
  throw new Error("Provide the expected owner User ID as the second argument.");
}

const terminalOrderStatuses = ["delivered", "completed", "returned", "cancelled"];

try {
  await connection();

  const [seller, owner] = await Promise.all([
    Seller.findById(storeId).select("ownerUserId status").lean(),
    User.findById(expectedOwnerId).select("role").lean(),
  ]);
  if (!seller) throw new Error("The supplied store ID does not match a Seller record.");

  const [products, targetListings, allSellerProductIds, historicalLegacyLines, openLegacyLines] = await Promise.all([
    Product.find({}).select("_id status hasVariants price listPrice quantity reserved variants").lean(),
    SellerListing.find({ sellerId: new mongoose.Types.ObjectId(storeId) })
      .select("productId quantity reserved isActive variants")
      .lean(),
    SellerListing.distinct("productId"),
    Order.aggregate([
      { $unwind: "$products" },
      { $match: { "products.listingId": null } },
      {
        $group: {
          _id: "$products.productId",
          historicalLineCount: { $sum: 1 },
          statuses: { $addToSet: "$orderStatus" },
        },
      },
    ]),
    Order.aggregate([
      { $match: { orderStatus: { $nin: terminalOrderStatuses } } },
      { $unwind: "$products" },
      {
        $match: {
          "products.listingId": null,
          "products.sellerCancelled": { $ne: true },
        },
      },
      {
        $group: {
          _id: "$products.productId",
          openLineCount: { $sum: 1 },
          openQuantity: { $sum: { $ifNull: ["$products.quantity", 0] } },
        },
      },
    ]),
  ]);

  const active = products.filter((product: any) => product.status === "active");
  const targetListingIds = new Set(targetListings.map((listing: any) => String(listing.productId)));
  const anyListingIds = new Set(allSellerProductIds.map((id: any) => String(id)));
  const activeById = new Map(active.map((product: any) => [String(product._id), product]));
  const openByProduct = new Map(openLegacyLines.map((row: any) => [String(row._id), row]));
  const historicalByProduct = new Map(historicalLegacyLines.map((row: any) => [String(row._id), row]));
  const activeVariants = active.filter((product: any) => product.hasVariants === true);
  const missingVariantIdentifiers = activeVariants.filter((product: any) =>
    (product.variants ?? []).some((variant: any) =>
      !String(variant.variantId ?? variant._id ?? variant.sku ?? "").trim(),
    ),
  );
  const variantsWithReservations = activeVariants.filter((product: any) =>
    (product.variants ?? []).some((variant: any) => Number(variant.reserved) > 0),
  );
  const rootReservedProducts = active.filter((product: any) => Number(product.reserved) > 0);
  const openOrderProducts = active.filter((product: any) => openByProduct.has(String(product._id)));
  const missingSingleItemPrice = active.filter((product: any) =>
    product.hasVariants !== true && !(Number(product.price) > 0 || Number(product.listPrice) > 0),
  );
  const missingVariantPrices = activeVariants.filter((product: any) =>
    (product.variants ?? []).some((variant: any) =>
      !(Number(variant.price) > 0 || Number(product.price) > 0 || Number(product.listPrice) > 0),
    ),
  );
  const stockSummary = active.reduce(
    (sum: any, product: any) => {
      if (product.hasVariants === true) {
        for (const variant of product.variants ?? []) {
          sum.variantUnits += Math.max(0, Number(variant.quantity) || 0);
          sum.variantReserved += Math.max(0, Number(variant.reserved) || 0);
        }
      } else {
        sum.singleUnits += Math.max(0, Number(product.quantity) || 0);
        sum.singleReserved += Math.max(0, Number(product.reserved) || 0);
      }
      return sum;
    },
    { singleUnits: 0, singleReserved: 0, variantUnits: 0, variantReserved: 0 },
  );
  const targetListingStock = targetListings.reduce(
    (sum: any, listing: any) => {
      const product = activeById.get(String(listing.productId));
      if (!product) return sum;
      sum.listingCount += 1;
      sum.activeListingCount += listing.isActive === true ? 1 : 0;
      if (product.hasVariants === true) {
        for (const variant of listing.variants ?? []) {
          sum.units += Math.max(0, Number(variant.quantity) || 0);
          sum.reserved += Math.max(0, Number(variant.reserved) || 0);
        }
      } else {
        sum.units += Math.max(0, Number(listing.quantity) || 0);
        sum.reserved += Math.max(0, Number(listing.reserved) || 0);
      }
      const rootStock = product.hasVariants === true
        ? (product.variants ?? []).reduce((variantSum: number, variant: any) => variantSum + (Number(variant.quantity) || 0), 0)
        : Number(product.quantity) || 0;
      if (rootStock > 0) sum.productsWithResidualRootStock += 1;
      return sum;
    },
    { listingCount: 0, activeListingCount: 0, units: 0, reserved: 0, productsWithResidualRootStock: 0 },
  );

  console.log(JSON.stringify({
    mode: "read-only-dry-run",
    store: {
      id: String(seller._id),
      ownerId: String(seller.ownerUserId),
      expectedOwnerId,
      ownerMatches: String(seller.ownerUserId) === expectedOwnerId,
      ownerRole: owner?.role ?? null,
      status: seller.status,
    },
    products: {
      total: products.length,
      active: active.length,
      draft: products.filter((product: any) => product.status === "draft").length,
      inactive: products.filter((product: any) => product.status === "inactive").length,
      activeWithVariants: activeVariants.length,
      activeWithAnySellerListing: active.filter((product: any) => anyListingIds.has(String(product._id))).length,
      activeAlreadyListedByTarget: active.filter((product: any) => targetListingIds.has(String(product._id))).length,
      targetListingStock,
      missingVariantIdentifiers: missingVariantIdentifiers.length,
      missingSingleItemPrice: missingSingleItemPrice.length,
      missingVariantPrices: missingVariantPrices.length,
      rootReservedProducts: rootReservedProducts.length,
      variantProductsWithReservations: variantsWithReservations.length,
      activeProductsWithOpenLegacyOrders: openOrderProducts.length,
      activeProductsWithHistoricalLegacyOrders: active.filter((product: any) => historicalByProduct.has(String(product._id))).length,
      stockSummary,
      openLegacyOrderLines: openLegacyLines.reduce((sum: number, row: any) => sum + row.openLineCount, 0),
      openLegacyOrderUnits: openLegacyLines.reduce((sum: number, row: any) => sum + row.openQuantity, 0),
      historicalLegacyOrderLines: historicalLegacyLines.reduce((sum: number, row: any) => sum + row.historicalLineCount, 0),
    },
    decision: owner && owner.role === "admin" && String(seller.ownerUserId) === expectedOwnerId
      ? "store ownership verified"
      : "stop: supplied store and admin owner do not match",
  }, null, 2));
} finally {
  await mongoose.disconnect();
}
