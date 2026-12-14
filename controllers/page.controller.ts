import type { Request, Response } from "express";
import mongoose from "mongoose";
import { z } from "zod";
import Page from "../models/Page.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

const PageValidationSchema = z.object({
  title: z.string().min(1, "Title is required").max(120),
  slug: z.string().min(1).max(100).optional(),
  excerpt: z.string().max(300).optional().default(""),
  content: z.string().optional().default(""),
  // Fixed: "" is a valid empty value, not a URL.
  featuredImage: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .default(""),
  metaTitle: z.string().max(60).optional().default(""),
  metaDescription: z.string().max(160).optional().default(""),
  metaKeywords: z.array(z.string()).optional().default([]),
  translations: z.any().optional(),
  status: z.enum(["draft", "review", "published", "archived"]).default("draft"),
  publishedAt: z.string().datetime().nullable().optional(),
  author: z.string().nullable().optional(),
  tags: z.array(z.string()).optional().default([]),
  category: z.string().optional().default(""),
  isFeatured: z.boolean().default(false),
});

function preprocess(raw: any) {
  const out = { ...raw };
  if (out.publishedAt === "") out.publishedAt = null;
  if (out.author === "") out.author = null;
  if (typeof out.translations === "string" && out.translations.trim()) {
    try {
      out.translations = JSON.parse(out.translations);
    } catch {
      out.translations = {};
    }
  }
  return out;
}

const KNOWN_PAGE_LOCALES = ["fr"] as const;
type KnownPageLocale = (typeof KNOWN_PAGE_LOCALES)[number];

function sanitizeTranslations(raw: any): Record<string, any> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, any> = {};
  for (const locale of KNOWN_PAGE_LOCALES) {
    const entry = raw[locale];
    if (!entry || typeof entry !== "object") continue;
    const clean: Record<string, any> = {};
    const strings: Array<keyof typeof clean> = [
      "title",
      "excerpt",
      "content",
      "metaTitle",
      "metaDescription",
    ];
    for (const key of strings) {
      const value = entry[key];
      if (typeof value === "string" && value.trim()) {
        clean[key] = value.trim();
      }
    }
    if (Array.isArray(entry.metaKeywords)) {
      clean.metaKeywords = entry.metaKeywords
        .map((keyword: unknown) => String(keyword ?? "").trim())
        .filter(Boolean)
        .slice(0, 30);
    }
    if (Object.keys(clean).length > 0) result[locale] = clean;
  }
  return result;
}

function pageLocale(req: Request): KnownPageLocale | null {
  const raw = String(req.query.locale ?? "").trim().toLowerCase();
  return (KNOWN_PAGE_LOCALES as readonly string[]).includes(raw)
    ? (raw as KnownPageLocale)
    : null;
}

/** Overlay a locale's content over the English root fields for public reads. */
function localizePage(doc: any, locale: KnownPageLocale | null) {
  if (!doc) return doc;
  const translated = locale ? doc.translations?.[locale] : null;
  if (!translated) return doc;
  return {
    ...doc,
    title: translated.title || doc.title,
    excerpt: translated.excerpt ?? doc.excerpt,
    content: translated.content ?? doc.content,
    metaTitle: translated.metaTitle || doc.metaTitle,
    metaDescription: translated.metaDescription || doc.metaDescription,
    metaKeywords:
      Array.isArray(translated.metaKeywords) && translated.metaKeywords.length
        ? translated.metaKeywords
        : doc.metaKeywords,
    contentLocale: locale,
  };
}

function serializePage(doc: any) {
  if (!doc) return null;
  return {
    ...doc,
    _id: doc._id.toString(),
    publishedAt: doc.publishedAt
      ? new Date(doc.publishedAt).toISOString()
      : null,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

/* ------------------------------- CREATE --------------------------------- */

export async function createPage(req: Request, res: Response): Promise<void> {
  await connection();

  const parsed = PageValidationSchema.safeParse(preprocess(req.body ?? {}));
  if (!parsed.success) {
    throw new ValidationError(parsed.error.flatten().fieldErrors as any);
  }
  const data = parsed.data;

  if (data.slug) {
    const existing = await Page.findOne({ slug: data.slug }).lean();
    if (existing) {
      throw new ValidationError({ slug: ["Slug already exists"] });
    }
  }

  const pageData: any = { ...data };
  if (data.translations !== undefined) {
    pageData.translations = sanitizeTranslations(data.translations);
  }
  if (pageData.publishedAt)
    pageData.publishedAt = new Date(pageData.publishedAt);
  else delete pageData.publishedAt;

  const page = new Page(pageData);
  await page.save();

  res.status(201).json({ success: true, data: serializePage(page.toObject()) });
}

/* ------------------------------- UPDATE --------------------------------- */

export async function updatePage(req: Request, res: Response): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid page ID"] });
  }
  await connection();

  const parsed = PageValidationSchema.safeParse(preprocess(req.body ?? {}));
  if (!parsed.success) {
    throw new ValidationError(parsed.error.flatten().fieldErrors as any);
  }
  const data = parsed.data;

  if (data.slug) {
    const existing = await Page.findOne({
      slug: data.slug,
      _id: { $ne: id },
    }).lean();
    if (existing) {
      throw new ValidationError({ slug: ["Slug already exists"] });
    }
  }

  const updateData: any = { ...data };
  if (data.translations !== undefined) {
    updateData.translations = sanitizeTranslations(data.translations);
  }

  // FIXED: only touch publishedAt when the caller explicitly provided it.
  // The original forced `null` on every update, un-publishing live pages.
  if (data.publishedAt !== undefined) {
    updateData.publishedAt = data.publishedAt
      ? new Date(data.publishedAt)
      : null;
  } else {
    delete updateData.publishedAt;
  }

  const updated = await Page.findByIdAndUpdate(id, updateData, {
    new: true,
    runValidators: true,
  }).lean();
  if (!updated) throw new AppError("Page not found", 404);

  res.json({ success: true, data: serializePage(updated) });
}

/* ------------------------------- DELETE --------------------------------- */

export async function deletePage(req: Request, res: Response): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid page ID"] });
  }
  await connection();

  const deleted = await Page.findByIdAndDelete(id);
  if (!deleted) throw new AppError("Page not found", 404);
  res.json({ success: true });
}

/* --------------------------------- LIST --------------------------------- */

/** Public: published page slugs for the storefront sitemap. */
export async function listPublishedPages(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const locale = pageLocale(req);
  const pages = await Page.find({ status: "published" })
    .select("_id title slug updatedAt translations")
    .sort({ updatedAt: -1 })
    .lean();
  res.json({
    data: pages.map((page: any) => {
      const localized = localizePage(page, locale);
      return {
        _id: String(page._id),
        title: String(localized.title ?? ""),
        slug: String(page.slug ?? ""),
        updatedAt:
          page.updatedAt instanceof Date
            ? page.updatedAt.toISOString()
            : (page.updatedAt ?? null),
        contentLocale: localized.contentLocale ?? "en",
      };
    }),
  });
}

export async function getPages(_req: Request, res: Response): Promise<void> {
  await connection();
  const pages = await Page.find({}).sort({ createdAt: -1 }).lean();
  res.json({ data: pages.map(serializePage) });
}

export async function getPageById(req: Request, res: Response): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid page ID"] });
  }
  await connection();
  const page = await Page.findById(id).lean();
  if (!page) throw new AppError("Page not found", 404);
  res.json({ data: serializePage(page) });
}

/**
 * Public endpoint: fetch a page by slug. Only returns published pages.
 * Used by the storefront to render `/pages/:slug`.
 */
export async function getPageBySlug(
  req: Request,
  res: Response,
): Promise<void> {
  const slug = param(req, "slug");
  await connection();
  const page = await Page.findOne({ slug, status: "published" }).lean();
  if (!page) throw new AppError("Page not found", 404);
  res.json({ data: serializePage(localizePage(page, pageLocale(req))) });
}
