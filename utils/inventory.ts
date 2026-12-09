import mongoose from "mongoose";
import Product from "../models/Product.js";
import SellerListing from "../models/SellerListing.js";
import Seller from "../models/Seller.js";

/**
 * Stock accounting for orders.
 *
 * Products can sell either a single pool (`product.quantity`) or per-variant
 * pools (`product.variants[].quantity`). Variant units are `reserved` when an
 * order is created, then converted to a deduction when payment is confirmed.
 * `reserved` is server-managed and never accepted from the client.
 */

function clampQty(value: unknown): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function applyStockStatus(productId: any): Promise<void> {
  const product: any = await Product.findById(productId)
    .select("hasVariants variants quantity lowStockThreshold")
    .lean();
  if (!product) return;

  const hasVariantStock =
    product.hasVariants === true &&
    Array.isArray(product.variants) &&
    product.variants.length > 0;

  const quantity = hasVariantStock
    ? product.variants.reduce(
        (sum: number, v: any) => sum + (Number(v?.quantity) || 0),
        0,
      )
    : Number(product.quantity) || 0;

  const low = Number(product.lowStockThreshold) || 5;
  const status =
    quantity <= 0 ? "out_of_stock" : quantity <= low ? "low_stock" : "in_stock";

  await Product.updateOne(
    { _id: product._id },
    {
      $set: {
        quantity,
        stock_quantity: quantity,
        stockQuantity: quantity,
        stockStatus: status,
        stock_status: status,
        lastInventoryUpdate: new Date(),
        last_inventory_update: new Date(),
      },
    },
  );
}

function variantIndex(variants: any[], ref: string): number {
  const wanted = String(ref);
  return (variants ?? []).findIndex(
    (v: any) =>
      String(v?.variantId ?? "") === wanted ||
      String(v?._id ?? "") === wanted ||
      String(v?.sku ?? "") === wanted,
  );
}

/** Deduct one order line from variant or product stock. */
export async function deductOrderItem(
  item: any,
): Promise<"ok" | "shortage" | "skipped"> {
  const quantity = clampQty(item?.quantity);
  if (!item?.productId || quantity <= 0) return "skipped";
  if (item?.inventoryDeducted) return "skipped";

  if (item?.listingId) {
    const listingVariantId = item.listingVariantId ? String(item.listingVariantId) : null;
    if (listingVariantId) {
      const result = await SellerListing.updateOne(
        {
          _id: item.listingId,
          variants: {
            $elemMatch: {
              variantId: listingVariantId,
              isActive: true,
              quantity: { $gte: quantity },
              reserved: { $gte: quantity },
            },
          },
        },
        {
          $inc: {
            "variants.$.quantity": -quantity,
            "variants.$.reserved": -quantity,
          },
        },
      );
      return result.modifiedCount > 0 ? "ok" : "shortage";
    }
    const result = await SellerListing.updateOne(
      {
        _id: item.listingId,
        quantity: { $gte: quantity },
        reserved: { $gte: quantity },
      },
      { $inc: { quantity: -quantity, reserved: -quantity } },
    );
    return result.modifiedCount > 0 ? "ok" : "shortage";
  }

  const variantId = item.variantId ? String(item.variantId) : null;

  if (variantId) {
    const product: any = await Product.findById(item.productId)
      .select("variants")
      .lean();
    const index = variantIndex(product?.variants ?? [], variantId);
    if (index < 0) return "shortage";

    const base = `variants.${index}`;
    const decremented = await Product.updateOne(
      { _id: item.productId, [`${base}.quantity`]: { $gte: quantity } },
      { $inc: { [`${base}.quantity`]: -quantity } },
    );
    if (decremented.modifiedCount === 0) return "shortage";

    // Release the reservation taken at checkout. Legacy orders created before
    // reservations existed may have no reserved amount, so this is guarded.
    await Product.updateOne(
      { _id: item.productId, [`${base}.reserved`]: { $gte: quantity } },
      { $inc: { [`${base}.reserved`]: -quantity } },
    );

    await applyStockStatus(item.productId);
    return "ok";
  }

  const decremented = await Product.updateOne(
    { _id: item.productId, quantity: { $gte: quantity } },
    { $inc: { quantity: -quantity } },
  );
  if (decremented.modifiedCount === 0) return "shortage";

  await applyStockStatus(item.productId);
  return "ok";
}

/** Release the reservation for an order line that will never be fulfilled. */
export async function releaseOrderItem(item: any): Promise<void> {
  const quantity = clampQty(item?.quantity);
  if (item?.inventoryDeducted) return;
  if (item?.listingId && quantity > 0) {
    const listingVariantId = item.listingVariantId ? String(item.listingVariantId) : null;
    if (listingVariantId) {
      await SellerListing.updateOne(
        {
          _id: item.listingId,
          variants: {
            $elemMatch: {
              variantId: listingVariantId,
              reserved: { $gte: quantity },
            },
          },
        },
        { $inc: { "variants.$.reserved": -quantity } },
      );
    } else {
      await SellerListing.updateOne(
        { _id: item.listingId, reserved: { $gte: quantity } },
        { $inc: { reserved: -quantity } },
      );
    }
    return;
  }
  const variantId = item?.variantId ? String(item.variantId) : null;
  if (!item?.productId || !variantId || quantity <= 0) return;

  const product: any = await Product.findById(item.productId)
    .select("variants")
    .lean();
  const index = variantIndex(product?.variants ?? [], variantId);
  if (index < 0) return;

  const base = `variants.${index}`;
  await Product.updateOne(
    { _id: item.productId, [`${base}.reserved`]: { $gte: quantity } },
    { $inc: { [`${base}.reserved`]: -quantity } },
  );
}

/** Put an order line back into stock (returns / cancellations). */
export async function restockOrderItem(item: any): Promise<void> {
  const quantity = clampQty(item?.quantity);
  if (!item?.productId || quantity <= 0) return;

  if (item?.listingId) {
    const listingVariantId = item.listingVariantId ? String(item.listingVariantId) : null;
    if (listingVariantId) {
      await SellerListing.updateOne(
        { _id: item.listingId, "variants.variantId": listingVariantId },
        { $inc: { "variants.$.quantity": quantity } },
      );
    } else {
      await SellerListing.updateOne(
        { _id: item.listingId },
        { $inc: { quantity } },
      );
    }
    return;
  }

  const variantId = item.variantId ? String(item.variantId) : null;
  if (variantId) {
    const product: any = await Product.findById(item.productId)
      .select("variants")
      .lean();
    const index = variantIndex(product?.variants ?? [], variantId);
    if (index < 0) return;
    await Product.updateOne(
      { _id: item.productId },
      { $inc: { [`variants.${index}.quantity`]: quantity } },
    );
    await applyStockStatus(item.productId);
    return;
  }

  await Product.updateOne(
    { _id: item.productId },
    { $inc: { quantity } },
  );
  await applyStockStatus(item.productId);
}

export async function releaseOrderReservations(order: any): Promise<void> {
  if (!order) return;
  if (
    order.inventoryDeducted &&
    (order.products ?? []).every((item: any) => !item?.listingId || item?.inventoryDeducted)
  ) {
    return;
  }
  for (const item of order.products ?? []) {
    await releaseOrderItem(item);
  }
}

/** Reserve seller-owned stock atomically while a COD order is outstanding. */
export async function reserveSellerListing(
  listingId: string,
  variantId: string | null,
  quantity: number,
): Promise<boolean> {
  const qty = clampQty(quantity);
  if (!qty) return false;

  for (let attempt = 0; attempt < 3; attempt++) {
    const listing: any = await SellerListing.findById(listingId)
      .select("sellerId quantity reserved variants isActive")
      .lean();
    if (!listing?.isActive) return false;
    if (!await Seller.exists({ _id: listing.sellerId, status: "approved" })) return false;

    if (variantId) {
      const variant = (listing.variants ?? []).find(
        (entry: any) => String(entry.variantId) === variantId && entry.isActive !== false,
      );
      if (!variant) return false;
      const reserved = Number(variant.reserved) || 0;
      const total = Number(variant.quantity) || 0;
      if (total - reserved < qty) return false;
      const result = await SellerListing.updateOne(
        {
          _id: listingId,
          variants: {
            $elemMatch: {
              variantId,
              isActive: true,
              reserved,
              quantity: { $gte: reserved + qty },
            },
          },
        },
        { $inc: { "variants.$.reserved": qty } },
      );
      if (result.modifiedCount > 0) return true;
      continue;
    }

    const reserved = Number(listing.reserved) || 0;
    const total = Number(listing.quantity) || 0;
    if (total - reserved < qty) return false;
    const result = await SellerListing.updateOne(
      {
        _id: listingId,
        isActive: true,
        reserved,
        quantity: { $gte: reserved + qty },
      },
      { $inc: { reserved: qty } },
    );
    if (result.modifiedCount > 0) return true;
  }
  return false;
}

export async function syncProductStock(productId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(productId)) return;
  await applyStockStatus(productId);
}
