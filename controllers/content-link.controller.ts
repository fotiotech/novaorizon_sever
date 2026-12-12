import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product from "../models/Product.js";
import Category from "../models/Category.js";
import Brand from "../models/Brand.js";
import { Collection } from "../models/Collection.js";
import Promotion from "../models/Promotion.js";
import Page from "../models/Page.js";
import Store from "../models/Store.js";
import { connection } from "../config/db.js";
import { AppError } from "../middleware/error.middleware.js";
import {
  isObjectId,
  parseContentLink,
  slugifyContentName,
} from "../utils/content-links.js";

const HIDDEN_PRODUCT_STATUSES: Array<"draft" | "inactive"> = [
  "draft",
  "inactive",
];

function queryString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Resolve a storefront content URL (or path) to a native destination. */
export async function resolveContentLink(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const raw = queryString(req.query.url) || queryString(req.query.href);
  if (!raw) throw new AppError("Content link not found", 404);
  if (raw.length > 2048) throw new AppError("Content link not found", 404);

  const parsed = parseContentLink(raw);
  if (!parsed) throw new AppError("Content link not found", 404);

  const requestedStoreId = queryString(req.query.storeId);
  const storeId =
    requestedStoreId && isObjectId(requestedStoreId)
      ? requestedStoreId
      : "";
  const ownerScope: Record<string, unknown> = storeId
    ? { storeId: new mongoose.Types.ObjectId(storeId) }
    : { storeId: { $exists: false } };

  const identifierIsId = isObjectId(parsed.identifier);
  let resolvedId: string | null = null;

  switch (parsed.contentType) {
    case "Product": {
      if (identifierIsId) {
        resolvedId = parsed.identifier;
        break;
      }
      const slug = parsed.slug ?? parsed.identifier;
      const product = await Product.findOne({
        slug,
        status: { $nin: HIDDEN_PRODUCT_STATUSES },
      })
        .select("_id")
        .lean();
      resolvedId = product ? String((product as any)._id) : null;
      break;
    }
    case "Category": {
      if (identifierIsId) {
        resolvedId = parsed.identifier;
        break;
      }
      const category = await Category.findOne({
        slug: parsed.slug ?? parsed.identifier,
      })
        .select("_id")
        .lean();
      resolvedId = category ? String((category as any)._id) : null;
      break;
    }
    case "Brand": {
      if (identifierIsId) {
        resolvedId = parsed.identifier;
        break;
      }
      const brand = await Brand.findOne({
        url_slug: parsed.slug ?? parsed.identifier,
        status: { $ne: "inactive" },
      })
        .select("_id")
        .lean();
      resolvedId = brand ? String((brand as any)._id) : null;
      break;
    }
    case "Collection": {
      if (identifierIsId) {
        const exists = await Collection.exists({
          _id: parsed.identifier,
          status: "active",
          ...ownerScope,
        });
        resolvedId = exists ? parsed.identifier : null;
        break;
      }
      const slug = parsed.slug ?? parsed.identifier;
      const rows: any[] = await Collection.find({
        status: "active",
        ...ownerScope,
      })
        .select("_id name")
        .lean();
      const match = rows.find(
        (row) =>
          slugifyContentName(String(row.name ?? "")) === slug ||
          String(row.name ?? "")
            .toLowerCase()
            .replace(/\s+/g, "-") === slug.toLowerCase(),
      );
      resolvedId = match ? String(match._id) : null;
      break;
    }
    case "Promotion": {
      if (identifierIsId) {
        const exists = await Promotion.exists({
          _id: parsed.identifier,
          isActive: true,
          ...ownerScope,
        });
        resolvedId = exists ? parsed.identifier : null;
        break;
      }
      const slug = parsed.slug ?? parsed.identifier;
      const now = new Date();
      const rows: any[] = await Promotion.find({
        isActive: true,
        startDate: { $lte: now },
        endDate: { $gte: now },
        ...ownerScope,
      })
        .select("_id name code displayLabel")
        .lean();
      const match = rows.find((row) => {
        const name = String(row.name ?? "");
        const label = String(row.displayLabel ?? "");
        const code = String(row.code ?? "");
        return (
          slugifyContentName(name) === slug ||
          (label && slugifyContentName(label) === slug) ||
          (code && code.toLowerCase() === slug.toLowerCase())
        );
      });
      resolvedId = match ? String(match._id) : null;
      break;
    }
    case "Page": {
      const page = await Page.exists({
        slug: parsed.identifier,
        status: "published",
      });
      if (!page) throw new AppError("Content link not found", 404);
      res.json({
        data: {
          contentType: "Page",
          identifier: parsed.identifier,
          id: null,
          slug: parsed.identifier,
          path: parsed.path,
        },
      });
      return;
    }
    case "Store": {
      const store = await Store.findOne({
        slug: parsed.identifier,
        status: "approved",
      })
        .select("_id slug")
        .lean();
      if (!store) throw new AppError("Content link not found", 404);
      res.json({
        data: {
          contentType: "Store",
          identifier: String((store as any).slug ?? parsed.identifier),
          id: String((store as any)._id),
          slug: String((store as any).slug ?? parsed.identifier),
          path: parsed.path,
        },
      });
      return;
    }
  }

  if (!resolvedId) throw new AppError("Content link not found", 404);

  res.json({
    data: {
      contentType: parsed.contentType,
      identifier: resolvedId,
      id: resolvedId,
      slug: parsed.slug,
      path: parsed.path,
    },
  });
}
