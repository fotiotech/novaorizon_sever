import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product from "../models/Product.js";
import SellerListing from "../models/SellerListing.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import {
  buildInventoryItem,
  planInventoryUpdate,
  summarizeInventory,
  type InventoryItem,
} from "../utils/inventory-stock.js";

const PRODUCT_FIELDS =
  "_id name sku quantity reserved lowStockThreshold status updatedAt hasVariants variants variantThemes";

function paramValue(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Inventory view: canonical product stock (single pool or per-variant) plus
 * seller-offer stock, combined for the admin stock screens.
 */
async function loadInventoryItems(
  filter: Record<string, any> = {},
): Promise<InventoryItem[]> {
  const products = await Product.find(filter)
    .select(PRODUCT_FIELDS)
    .sort({ name: 1 })
    .lean();
  if (products.length === 0) return [];

  const listings = await SellerListing.find({
    productId: { $in: products.map((product: any) => product._id) },
  })
    .populate({ path: "sellerId", select: "businessName slug status" })
    .sort({ createdAt: -1 })
    .lean();

  const listingsByProduct = new Map<string, any[]>();
  for (const listing of listings as any[]) {
    const key = String(listing.productId);
    const rows = listingsByProduct.get(key) ?? [];
    rows.push(listing);
    listingsByProduct.set(key, rows);
  }

  return products.map((product: any) =>
    buildInventoryItem(product, listingsByProduct.get(String(product._id)) ?? []),
  );
}

export async function getInventory(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const items = await loadInventoryItems();
  res.json({ data: items });
}

export async function updateInventory(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const productId = paramValue(req, "productId");
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid product ID."] });
  }
  const product = await Product.findById(productId);
  if (!product) throw new AppError("Product not found", 404);

  const listings = await SellerListing.find({ productId: product._id }).lean();
  const plan = planInventoryUpdate(product.toObject(), listings as any[], req.body ?? {});
  if (Object.keys(plan.errors).length > 0) {
    throw new ValidationError(plan.errors);
  }

  // Apply canonical platform stock.
  if (plan.lowStockThreshold !== undefined) {
    product.lowStockThreshold = plan.lowStockThreshold;
  }
  if (plan.productQuantity !== undefined) {
    product.quantity = plan.productQuantity;
  }
  if (plan.variantQuantities && plan.variantQuantities.length > 0) {
    for (const update of plan.variantQuantities) {
      const target = product.variants[update.index];
      if (target) target.quantity = update.quantity;
    }
    product.markModified("variants");
  }
  if (product.hasVariants === true && Array.isArray(product.variants) && product.variants.length > 0) {
    // Keep the root total in sync with per-variant stock.
    product.quantity = product.variants.reduce(
      (sum: number, variant: any) => sum + Math.max(0, Number(variant?.quantity) || 0),
      0,
    );
  }
  await product.save();

  // Apply seller-offer stock updates (reserved units are protected by the planner).
  for (const update of plan.listingUpdates ?? []) {
    const listing = await SellerListing.findById(update.listingId);
    if (!listing) continue;
    if (update.quantity !== undefined) {
      listing.quantity = update.quantity;
    }
    if (update.variants && update.variants.length > 0) {
      for (const variantUpdate of update.variants) {
        const target = listing.variants[variantUpdate.index];
        if (target) target.quantity = variantUpdate.quantity;
      }
      listing.markModified("variants");
    }
    await listing.save();
  }

  const [item] = await loadInventoryItems({ _id: product._id });
  res.json({
    data: {
      ...(item ?? {}),
      message: "Success",
    },
  });
}

export async function getInventoryStats(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const items = await loadInventoryItems();
  res.json({ data: summarizeInventory(items) });
}
