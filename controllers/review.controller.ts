import type { Request, Response } from "express";
import mongoose from "mongoose";
import { Review } from "../models/Review.js";
import "../models/Product.js";
import "../models/User.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import Product from "../models/Product.js";
import { consumeRateLimit } from "../utils/rate-limit.js";

/** Admin review moderation. Reviews are embedded on Product.reviewsRatings. */

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * GET /api/reviews — every review row embedded on a product, flattened into the
 * admin table. `_id` is the composite `<productId>:<userId>` identifier.
 *
 * The legacy `Review` collection is never written by the storefront, so it is
 * not consulted here (only the delete fallback still understands its ids).
 */
export async function listReviews(req: Request, res: Response): Promise<void> {
  await connection();

  const { page = "1", limit = "10", rating, search } = req.query as Record<
    string,
    string | undefined
  >;
  const pageNum = Math.max(1, Number(page) || 1);
  const limitNum = Math.min(100, Math.max(1, Number(limit) || 10));
  const skip = (pageNum - 1) * limitNum;

  const ratingValue = rating ? Number(rating) : null;
  if (
    ratingValue !== null &&
    (!Number.isInteger(ratingValue) || ratingValue < 1 || ratingValue > 5)
  ) {
    throw new ValidationError({ rating: ["Rating must be between 1 and 5"] });
  }
  const searchText = String(search ?? "").trim();
  const searchRe = searchText ? new RegExp(escapeRegex(searchText), "i") : null;

  const prefilter: Record<string, any> = {};
  if (ratingValue !== null) prefilter["reviewsRatings.rating"] = ratingValue;
  if (searchRe) {
    prefilter.$or = [{ name: searchRe }, { "reviewsRatings.comment": searchRe }];
  }

  const pipeline: any[] = [
    ...(Object.keys(prefilter).length ? [{ $match: prefilter }] : []),
    { $unwind: "$reviewsRatings" },
    {
      $lookup: {
        from: "users",
        localField: "reviewsRatings.user",
        foreignField: "_id",
        as: "reviewUser",
      },
    },
    { $addFields: { reviewUser: { $ifNull: [{ $first: "$reviewUser" }, null] } } },
  ];

  const rowMatch: Record<string, any> = {};
  if (ratingValue !== null) rowMatch["reviewsRatings.rating"] = ratingValue;
  const rowOr: any[] = [];
  if (searchRe) {
    rowOr.push(
      { "reviewsRatings.comment": searchRe },
      { name: searchRe },
      { "reviewUser.name": searchRe },
      { "reviewUser.email": searchRe },
    );
  }
  if (Object.keys(rowMatch).length || rowOr.length) {
    pipeline.push({
      $match: { ...rowMatch, ...(rowOr.length ? { $or: rowOr } : {}) },
    });
  }
  pipeline.push({
    $addFields: {
      reviewAt: { $ifNull: ["$reviewsRatings.createdAt", "$reviewsRatings.updatedAt"] },
    },
  });
  pipeline.push({ $sort: { reviewAt: -1, "reviewsRatings._id": -1 } });

  const [rows, totals] = await Promise.all([
    Product.aggregate([...pipeline, { $skip: skip }, { $limit: limitNum }]),
    Product.aggregate([...pipeline, { $count: "total" }]),
  ]);
  const total = Number((totals as any[])[0]?.total ?? 0) || 0;

  res.json({
    data: {
      reviews: (rows as any[]).map((row) => {
        const review = row.reviewsRatings ?? {};
        const user = row.reviewUser ?? {};
        const userName =
          [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
          String(user.name ?? "").trim();
        const comment = String(review.comment ?? "");
        return {
          _id: `${String(row._id)}:${String(review.user)}`,
          productId: String(row._id),
          userId: String(review.user),
          rating: Number(review.rating) || 0,
          comment,
          reviewText: comment,
          createdAt: review.createdAt ?? null,
          updatedAt: review.updatedAt ?? review.createdAt ?? null,
          productName: row.name ? String(row.name) : null,
          userName: userName || null,
          userEmail: user.email ?? null,
          status: "approved",
        };
      }),
      total,
      pages: Math.ceil(total / limitNum) || 0,
      currentPage: pageNum,
    },
  });
}

/**
 * DELETE /api/reviews/:id — accepts the composite `<productId>:<userId>`
 * identifier for an embedded review, or a legacy Review ObjectId.
 */
export async function deleteReview(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  await connection();

  if (id.includes(":")) {
    const [productId, userId] = id.split(":");
    if (
      !mongoose.Types.ObjectId.isValid(productId) ||
      !mongoose.Types.ObjectId.isValid(userId)
    ) {
      throw new ValidationError({ id: ["Invalid review id"] });
    }
    const product: any = await Product.findById(productId)
      .select("reviewsRatings")
      .lean();
    if (!product) throw new AppError("Review not found", 404);

    const rows: any[] = Array.isArray(product.reviewsRatings)
      ? product.reviewsRatings
      : [];
    const remaining = rows.filter((row) => String(row.user) !== String(userId));
    if (remaining.length === rows.length) {
      throw new AppError("Review not found", 404);
    }

    const ratingAverage =
      remaining.length > 0
        ? remaining.reduce((sum, row) => sum + (Number(row.rating) || 0), 0) /
          remaining.length
        : 0;

    await Product.updateOne(
      { _id: productId },
      {
        $pull: { reviewsRatings: { user: new mongoose.Types.ObjectId(userId) } },
        $set: { ratingCount: remaining.length, ratingAverage },
      },
    );

    res.json({ success: true });
    return;
  }

  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid review id"] });
  }

  // Legacy fallback for ids produced by the retired Review collection.
  const deleted = await Review.findByIdAndDelete(id);
  if (!deleted) throw new AppError("Review not found", 404);
  res.json({ success: true });
}
/* --------------------------- customer: create --------------------------- */

/**
 * POST /api/reviews/products/:id — signed-in customer adds or edits their
 * review. Reviews are embedded on the product (`reviewsRatings`), one row
 * per user.
 */
export async function upsertProductReview(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = req.user!.id;
  const productId = param(req, "id");

  const limit = consumeRateLimit(`review:${userId}`, 10, 60 * 60 * 1000);
  if (!limit.ok) {
    throw new AppError("Too many reviews. Please try again later.", 429);
  }

  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid product id"] });
  }

  const rating = Number(req.body?.rating);
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    throw new ValidationError({ rating: ["Rating must be between 1 and 5"] });
  }
  const comment = String(req.body?.comment ?? "")
    .trim()
    .slice(0, 1000);

  await connection();

  const product: any = await Product.findById(productId);
  if (!product) throw new AppError("Product not found", 404);

  const rows: any[] = Array.isArray(product.reviewsRatings)
    ? product.reviewsRatings
    : [];

  const existing = rows.find((r) => String(r.user) === String(userId));
  if (existing) {
    existing.rating = rating;
    existing.comment = comment;
    existing.updatedAt = new Date();
  } else {
    rows.push({
      user: new mongoose.Types.ObjectId(userId),
      rating,
      comment,
    });
  }

  product.reviewsRatings = rows;
  await product.save();

  res.json({ success: true });
}
/* ------------------------- customer: my reviews ------------------------- */

/**
 * GET /api/reviews/mine — the signed-in customer's reviews. Reviews are
 * embedded on the product document (`reviewsRatings`).
 */
export async function listMyReviews(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = req.user!.id;
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 8));
  const skip = (page - 1) * limit;

  await connection();

  const filter = { "reviewsRatings.user": new mongoose.Types.ObjectId(userId) };

  const [products, total] = await Promise.all([
    Product.find(filter)
      .select("name mainImage images reviewsRatings")
      .skip(skip)
      .limit(limit)
      .lean(),
    Product.countDocuments(filter),
  ]);

  const reviews = (products as any[]).flatMap((product) => {
    const rows = (product.reviewsRatings ?? []).filter(
      (r: any) => String(r.user) === String(userId),
    );

    return rows.map((r: any, index: number) => ({
      _id: `${product._id}-${index}`,
      productId: {
        _id: String(product._id),
        name: product.name,
        mainImage:
          product.mainImage ??
          (Array.isArray(product.images) ? product.images[0] : undefined),
      },
      rating: Number(r.rating) || 0,
      reviewText: r.comment ?? "",
      helpfulCount: 0,
      mediaUrl: [],
      createdAt: r.updatedAt ?? r.createdAt ?? null,
    }));
  });

  res.json({
    data: {
      reviews,
      total,
      pages: Math.max(1, Math.ceil(total / limit)),
      currentPage: page,
    },
  });
}

/** DELETE /api/reviews/mine/:productId — remove the caller's review. */
export async function deleteMyReview(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = req.user!.id;
  const productId = param(req, "productId");

  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid product id"] });
  }

  await connection();

  const product: any = await Product.findById(productId);
  if (!product) throw new AppError("Product not found", 404);

  const before = (product.reviewsRatings ?? []).length;
  product.reviewsRatings = (product.reviewsRatings ?? []).filter(
    (r: any) => String(r.user) !== String(userId),
  );

  if (product.reviewsRatings.length === before) {
    throw new AppError("Review not found", 404);
  }

  await product.save();
  res.json({ success: true });
}
