import mongoose from "mongoose";
import Product from "../models/Product.js";

/** Keep the product-side reverse index in sync with a promotion's explicit targets. */
export async function syncPromotionProductRefs(
  promotionId: string | mongoose.Types.ObjectId,
  productIds: Array<string | mongoose.Types.ObjectId>,
): Promise<void> {
  const id = String(promotionId);
  if (!mongoose.Types.ObjectId.isValid(id)) return;
  const promotion = new mongoose.Types.ObjectId(id);
  const products = [...new Set((productIds ?? []).map(String))]
    .filter((value) => mongoose.Types.ObjectId.isValid(value))
    .map((value) => new mongoose.Types.ObjectId(value));

  await Product.updateMany(
    { promotionIds: promotion, _id: { $nin: products } },
    { $pull: { promotionIds: promotion } },
  );
  if (products.length > 0) {
    await Product.updateMany(
      { _id: { $in: products } },
      { $addToSet: { promotionIds: promotion } },
    );
  }
}
