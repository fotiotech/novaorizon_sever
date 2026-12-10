import type { Request, Response } from "express";
import mongoose from "mongoose";
import Order from "../models/Order.js";
import Store from "../models/Store.js";
import StoreFollow from "../models/StoreFollow.js";
import StoreReview from "../models/StoreReview.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { consumeRateLimit } from "../utils/rate-limit.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function storeIdFromParam(value: string): mongoose.Types.ObjectId | null {
  return mongoose.Types.ObjectId.isValid(value)
    ? new mongoose.Types.ObjectId(value)
    : null;
}

/** Public store profile, activity, reviews and the caller's verified orders. */
export async function getPublicStore(req: Request, res: Response): Promise<void> {
  await connection();
  const identifier = param(req, "slug");
  const store: any = await Store.findOne({
    ...(mongoose.Types.ObjectId.isValid(identifier)
      ? { _id: identifier }
      : { slug: identifier }),
    status: "approved",
  })
    .select("businessName slug website deliveryRegions estimatedDeliveryDays createdAt followerCount ratingAverage ratingCount")
    .lean();
  if (!store) throw new AppError("Store not found.", 404);

  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(30, Math.max(1, Number(req.query.pageSize) || 10));
  const [reviews, total, isFollowing] = await Promise.all([
    StoreReview.find({ storeId: store._id })
      .populate("userId", "name image")
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    StoreReview.countDocuments({ storeId: store._id }),
    req.user
      ? StoreFollow.exists({ storeId: store._id, userId: req.user.id })
      : Promise.resolve(false),
  ]);

  let reviewableOrders: Array<Record<string, unknown>> = [];
  if (req.user) {
    const orders: any[] = await Order.find({
      userId: req.user.id,
      sellerFulfillments: {
        $elemMatch: { sellerId: store._id, status: "delivered" },
      },
    })
      .select("orderNumber createdAt sellerFulfillments")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const delivered = orders.filter((order) =>
      (order.sellerFulfillments ?? []).some(
        (group: any) => String(group.sellerId) === String(store._id) && group.status === "delivered",
      ),
    );
    const existingReviews = await StoreReview.find({
      storeId: store._id,
      userId: req.user.id,
      orderNumber: { $in: delivered.map((order) => order.orderNumber) },
    })
      .select("orderNumber rating reviewText")
      .lean();
    const byOrder = new Map(existingReviews.map((review: any) => [review.orderNumber, review]));
    reviewableOrders = delivered.map((order) => {
      const review: any = byOrder.get(order.orderNumber);
      return {
        orderNumber: order.orderNumber,
        deliveredAt: order.createdAt,
        reviewed: Boolean(review),
        rating: review?.rating ?? null,
        reviewText: review?.reviewText ?? "",
      };
    });
  }

  res.json({
    data: {
      store,
      isFollowing: Boolean(isFollowing),
      reviews: reviews.map((review: any) => ({
        _id: String(review._id),
        userName: review.userId?.name || "Customer",
        userImage: review.userId?.image ?? null,
        rating: review.rating,
        reviewText: review.reviewText,
        verifiedPurchase: true,
        createdAt: review.createdAt,
      })),
      reviewTotal: total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      reviewableOrders,
    },
  });
}

export async function followStore(req: Request, res: Response): Promise<void> {
  await connection();
  const storeId = storeIdFromParam(param(req, "storeId"));
  if (!storeId) throw new ValidationError({ storeId: ["Invalid store ID."] });
  const store: any = await Store.findOne({ _id: storeId, status: "approved" })
    .select("ownerUserId followerCount")
    .lean();
  if (!store) throw new AppError("Store not found.", 404);
  if (String(store.ownerUserId) === req.user!.id) {
    throw new AppError("You cannot follow your own store.", 409);
  }

  try {
    await StoreFollow.create({ storeId, userId: new mongoose.Types.ObjectId(req.user!.id) });
    await Store.updateOne({ _id: storeId }, { $inc: { followerCount: 1 } });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
  }
  const updated: any = await Store.findById(storeId).select("followerCount").lean();
  res.json({ data: { following: true, followerCount: Number(updated?.followerCount) || 0 } });
}

export async function unfollowStore(req: Request, res: Response): Promise<void> {
  await connection();
  const storeId = storeIdFromParam(param(req, "storeId"));
  if (!storeId) throw new ValidationError({ storeId: ["Invalid store ID."] });
  const removed = await StoreFollow.findOneAndDelete({ storeId, userId: req.user!.id });
  if (removed) {
    await Store.updateOne(
      { _id: storeId, followerCount: { $gt: 0 } },
      { $inc: { followerCount: -1 } },
    );
  }
  const store: any = await Store.findById(storeId).select("followerCount").lean();
  if (!store) throw new AppError("Store not found.", 404);
  res.json({ data: { following: false, followerCount: Number(store.followerCount) || 0 } });
}

/** Only customers whose fulfillment was delivered may rate a store. */
export async function upsertStoreReview(req: Request, res: Response): Promise<void> {
  const userId = req.user!.id;
  const storeId = storeIdFromParam(param(req, "storeId"));
  if (!storeId) throw new ValidationError({ storeId: ["Invalid store ID."] });
  const orderNumber = String(req.body?.orderNumber ?? "").trim().slice(0, 80);
  const rating = Number(req.body?.rating);
  const reviewText = String(req.body?.reviewText ?? "").trim().slice(0, 1000);
  if (!orderNumber) throw new ValidationError({ orderNumber: ["Select a delivered order."] });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new ValidationError({ rating: ["Rating must be between 1 and 5."] });
  }
  const limit = consumeRateLimit(`store-review:${userId}`, 20, 60 * 60 * 1000);
  if (!limit.ok) throw new AppError("Too many store reviews. Try again later.", 429);

  await connection();
  const [store, order] = await Promise.all([
    Store.findOne({ _id: storeId, status: "approved" }).select("_id"),
    Order.findOne({
      orderNumber,
      userId,
      sellerFulfillments: {
        $elemMatch: { sellerId: storeId, status: "delivered" },
      },
    }).select("_id"),
  ]);
  if (!store) throw new AppError("Store not found.", 404);
  if (!order) throw new AppError("A store review is available after its order has been delivered.", 403);

  await StoreReview.findOneAndUpdate(
    { storeId, userId, orderNumber },
    { $set: { rating, reviewText } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  );
  const [aggregate]: any[] = await StoreReview.aggregate([
    { $match: { storeId } },
    { $group: { _id: null, average: { $avg: "$rating" }, count: { $sum: 1 } } },
  ]);
  await Store.updateOne(
    { _id: storeId },
    {
      $set: {
        ratingAverage: Math.round((Number(aggregate?.average) || 0) * 10) / 10,
        ratingCount: Number(aggregate?.count) || 0,
      },
    },
  );
  res.json({
    data: {
      success: true,
      ratingAverage: Math.round((Number(aggregate?.average) || 0) * 10) / 10,
      ratingCount: Number(aggregate?.count) || 0,
    },
  });
}
