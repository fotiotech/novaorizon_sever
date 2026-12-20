import type { Request, Response } from "express";
import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import slugify from "slugify";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import ProductEditRequest from "../models/ProductEditRequest.js";
import "../models/Brand.js";
import Category from "../models/Category.js";
import { connection } from "../config/db.js";
import {
  resolveRenderPricing,
  resolveRenderPromotions,
} from "../utils/render-promotions.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { safeValidateProductCreateOrUpdate } from "../schemas/product.schema.js";
import {
  getCategoryAttributeSets,
  type AttributeSetResult,
} from "../utils/category-inheritance.js";
import { saveProductDraftForUser } from "../utils/draft.service.js";
import { NEW_PRODUCT_DRAFT_KEY } from "../utils/draft-keys.js";
import { embedProduct } from "../utils/embedProduct.js";
import { buildEmbeddingText } from "../utils/embedding.js";
import { deleteS3Object } from "../utils/s3.js";
import { isValidBarcode } from "../utils/barcode.js";
import { normalizeRelatedProducts } from "../utils/related-products.js";
import { sanitizeProductTranslations } from "../utils/product-locale.js";
import { attachSellerOffers } from "./catalog.controller.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

/* ----------------------------- constants -------------------------------- */

const RECREATE_SOURCE_FIELD = "_recreateSourceId";
const HEX_24 = /^[a-f0-9]{24}$/i;

const normalizeKey = (k: string) =>
  String(k ?? "").replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

const isCarrierCode = (k: unknown) =>
  normalizeKey(String(k ?? "")).replace(/[^a-z0-9]/gi, "").toLowerCase() === "carrier";

/* ----------------------------- helpers ---------------------------------- */

function toObjectId(value: any): mongoose.Types.ObjectId | null {
  if (!value) return null;
  try {
    return new mongoose.Types.ObjectId(value);
  } catch {
    return null;
  }
}

function coerceRef(value: any): mongoose.Types.ObjectId | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value === "string") {
    const t = value.trim();
    if (!HEX_24.test(t)) return null;
    return toObjectId(t);
  }
  if (
    value instanceof mongoose.Types.ObjectId ||
    value?._bsontype === "ObjectId" ||
    typeof value?.toHexString === "function"
  ) {
    try {
      const hex = value.toHexString();
      return HEX_24.test(hex) ? new mongoose.Types.ObjectId(hex) : null;
    } catch {
      return null;
    }
  }
  if (value?._id !== undefined && value?._id !== null) {
    return coerceRef(value._id);
  }
  return null;
}

function preSanitizeRefs<T extends Record<string, any>>(input: T): T {
  if (!input || typeof input !== "object") return input;
  const out: any = { ...input };
  for (const key of ["brand", "categoryId", "carrier"]) {
    if (key in out) {
      const coerced = coerceRef(out[key]);
      if (coerced instanceof mongoose.Types.ObjectId) {
        out[key] = coerced.toString();
      } else if (coerced === null) {
        out[key] = null;
      } else {
        out[key] = undefined;
      }
    }
  }
  return out;
}

function generateSlug(name: string, department?: string | null): string {
  return slugify(`${name}${department ? `-${department}` : ""}`, {
    lower: true,
  });
}

function normalizeStatus(status: unknown): "draft" | "active" | "inactive" {
  const s = String(status ?? "draft").toLowerCase();
  if (s === "active" || s === "inactive" || s === "draft") {
    return s as "draft" | "active" | "inactive";
  }
  return "draft";
}

function isEnabledFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  return ["true", "1", "yes", "on"].includes(
    String(value ?? "").trim().toLowerCase(),
  );
}

function sanitizeProductCode(
  code: any,
): { type: string; value: string } | null {
  if (code === undefined || code === null) return null;
  let raw = code;
  for (let i = 0; i < 5 && Array.isArray(raw); i++) raw = raw[0];
  if (!raw || typeof raw !== "object") return null;
  const type = raw.type || "";
  const value = raw.value || "";
  if (!type || !value) return null;
  return { type: String(type), value: String(value) };
}

function normalizeProductCode(code: any): { type: string; value: string } | null {
  const sanitized = sanitizeProductCode(code);
  if (!sanitized) return null;
  const type = sanitized.type.toUpperCase();
  if (!["EAN", "UPC", "ISBN"].includes(type)) return sanitized;
  const digits = sanitized.value.replace(/\D/g, "");
  const validatorType = type === "UPC" ? "UPC-A" : type === "ISBN" ? "ISBN-13" : "EAN-13";
  if (!isValidBarcode(digits, validatorType)) {
    throw new ValidationError({ productCode: ["Enter a valid EAN-13, UPC-A, or ISBN-13 barcode."] });
  }
  return { type, value: digits };
}

function normalizedBarcode(code: any): string | null {
  const normalized = normalizeProductCode(code);
  if (!normalized || !["EAN", "UPC", "ISBN"].includes(normalized.type)) return null;
  return normalized.value.length === 12 ? `0${normalized.value}` : normalized.value;
}

async function assertBarcodeAvailable(
  code: any,
  excludeId?: mongoose.Types.ObjectId | null,
): Promise<string | null> {
  const normalized = normalizedBarcode(code);
  if (!normalized) return null;
  const aliases = [normalized];
  if (normalized.startsWith("0") && normalized.length === 13) aliases.push(normalized.slice(1));
  const clauses: Record<string, any>[] = [
    { normalizedBarcode: normalized },
    { "productCode.value": { $in: aliases } },
    { "variants.normalizedBarcode": normalized },
    { "variants.productCode.value": { $in: aliases } },
  ];
  const filter: Record<string, any> = excludeId
    ? { $and: [{ _id: { $ne: excludeId } }, { $or: clauses }] }
    : { $or: clauses };
  const duplicate = await Product.findOne(filter).select("_id name").lean();
  if (duplicate) {
    throw new AppError("This barcode is already assigned to another catalog product.", 409);
  }
  return normalized;
}

async function assertVariantBarcodesAvailable(
  variants: any[],
  excludeId?: mongoose.Types.ObjectId | null,
): Promise<void> {
  const seen = new Set<string>();
  for (const variant of variants) {
    const normalized = typeof variant?.normalizedBarcode === "string"
      ? variant.normalizedBarcode
      : null;
    if (!normalized) continue;
    if (seen.has(normalized)) {
      throw new AppError("A product code can only identify one variant in this product.", 409);
    }
    seen.add(normalized);
    const aliases = [normalized];
    if (normalized.startsWith("0") && normalized.length === 13) aliases.push(normalized.slice(1));
    const filter: Record<string, any> = {
      $or: [
        { normalizedBarcode: normalized },
        { "productCode.value": { $in: aliases } },
        { "variants.normalizedBarcode": normalized },
        { "variants.productCode.value": { $in: aliases } },
      ],
    };
    if (excludeId) filter._id = { $ne: excludeId };
    const duplicate = await Product.findOne(filter).select("_id name").lean();
    if (duplicate) {
      throw new AppError("This barcode is already assigned to another catalog variant.", 409);
    }
  }
}

function normalizeVariantValuesMap(
  data: any,
): Record<string, string[]> | undefined {
  if (!data) return undefined;

  const absorbObject = (obj: Record<string, any>) => {
    const out: Record<string, string[]> = {};
    Object.entries(obj).forEach(([k, v]) => {
      const key = normalizeKey(k);
      if (!key) return;
      out[key] = Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string")
        : v !== undefined && v !== null
          ? [String(v)]
          : [];
    });
    return out;
  };

  if (Array.isArray(data)) {
    const isKvArray =
      data.length > 0 &&
      data.every((x) => x && typeof x === "object" && "k" in x && "v" in x);
    if (isKvArray) {
      const out: Record<string, string[]> = {};
      data.forEach((item: any) => {
        const key = normalizeKey(item.k);
        if (!key) return;
        out[key] = Array.isArray(item.v) ? item.v : [item.v];
      });
      return out;
    }
    if (data.length === 1 && data[0] && typeof data[0] === "object") {
      return absorbObject(data[0]);
    }
    return undefined;
  }
  if (typeof data === "object") return absorbObject(data);
  return undefined;
}

function serialize(doc: any): any {
  if (!doc) return doc;
  const obj = doc.toObject ? doc.toObject() : doc;
  return JSON.parse(JSON.stringify(obj));
}

interface CategoryAttributeInfo {
  requiredCodes: string[];
  variantThemeCodes: Set<string>;
  variantFieldCodes: Set<string>;
  offerCodes: Set<string>;
  productCodeFieldCodes: Set<string>;
}

async function getCategoryAttributeInfo(
  categoryId: string,
): Promise<CategoryAttributeInfo> {
  const attributeSets: AttributeSetResult[] =
    await getCategoryAttributeSets(categoryId);
  const requiredCodes: string[] = [];
  const variantThemeCodes = new Set<string>();
  const variantFieldCodes = new Set<string>();
  const offerCodes = new Set<string>();
  const productCodeFieldCodes = new Set<string>();

  const walk = (groups: any[]) => {
    for (const group of groups ?? []) {
      const groupCode = normalizeKey(String(group.code ?? ""));
      for (const attr of group.attributes ?? []) {
        if (!attr.code) continue;
        const code = normalizeKey(attr.code);
        if (attr.isOffer) {
          offerCodes.add(code);
          continue;
        }
        // Carriers are store shipping configuration, not product attributes.
        if (isCarrierCode(attr.code)) continue;
        if (groupCode === "productCode") productCodeFieldCodes.add(code);
        if (attr.isRequired) {
          if (attr.code !== "sale_price" && attr.code !== "salePrice") {
            requiredCodes.push(code);
          }
        }
        // Attributes flagged `isVariant` in the category property define the
        // variant axes. The group-code convention is kept as a fallback for
        // properties authored before the flag existed.
        if (attr.isVariant || groupCode === "variantThemes")
          variantThemeCodes.add(code);
        if (attr.isVariant || attr.isVariantAttribute)
          variantFieldCodes.add(code);
      }
      if (group.children?.length) walk(group.children);
    }
  };
  for (const set of attributeSets) walk(set.groups);

  return {
    requiredCodes,
    variantThemeCodes,
    variantFieldCodes,
    offerCodes,
    productCodeFieldCodes,
  };
}

function clampInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Stable identity for a variant row, derived from its axis values. */
function variantKey(v: any, themes: string[]): string {
  return themes
    .map((t) => String(v?.[normalizeKey(t)] ?? v?.[t] ?? ""))
    .join("|");
}

function sanitizeVariantData(
  payload: Record<string, any>,
  categoryVariantThemes: Set<string>,
  categoryVariantFields: Set<string>,
  existingVariants: any[] = [],
): void {
  const wantsVariants = payload.hasVariants === true;

  if ((categoryVariantThemes.size === 0 && categoryVariantFields.size === 0) || !wantsVariants) {
    payload.hasVariants = false;
    payload.variants = [];
    payload.variantThemes = [];
    payload.variantValues = {};
    return;
  }

  const declaredThemes: string[] = Array.isArray(payload.variantThemes)
    ? payload.variantThemes
        .map((c: any) => String(c))
        .filter((c: string) => categoryVariantThemes.has(normalizeKey(c)))
    : [];

  if (declaredThemes.length === 0 && categoryVariantFields.size === 0) {
    payload.hasVariants = false;
    payload.variants = [];
    payload.variantThemes = [];
    payload.variantValues = {};
    return;
  }

  payload.variantThemes = declaredThemes;

  if (Array.isArray(payload.variants)) {
    payload.variants = payload.variants.filter((v: any) => {
      if (!v || typeof v !== "object") return false;
      return declaredThemes.every((theme) => {
        const key = normalizeKey(theme);
        const value = v[key] ?? v[theme];
        return value !== undefined && value !== null && value !== "";
      });
    });
  } else {
    payload.variants = [];
  }

  // Variant inventory is server-managed:
  //  - `variantId` is generated once and kept stable across saves
  //  - `reserved` is never taken from the client
  //  - `quantity` / `lowStockThreshold` are clamped numbers
  const existingByKey = new Map<string, any>();
  const existingById = new Map<string, any>();
  for (const v of existingVariants ?? []) {
    existingByKey.set(variantKey(v, declaredThemes), v);
    if (v?.variantId) existingById.set(String(v.variantId), v);
  }

  payload.variants = payload.variants.map((v: any) => {
    const prev = (v?.variantId ? existingById.get(String(v.variantId)) : undefined) ??
      existingByKey.get(variantKey(v, declaredThemes));
    return {
      ...v,
      variantId:
        typeof v.variantId === "string" && v.variantId
          ? v.variantId
          : (prev?.variantId ?? randomUUID()),
      quantity: clampInt(v.quantity ?? prev?.quantity, 0),
      lowStockThreshold: clampInt(
        v.lowStockThreshold ?? prev?.lowStockThreshold,
        5,
      ),
      reserved: clampInt(prev?.reserved, 0),
    };
  });

  // A category attribute with isVariantAttribute is a product field while
  // hasVariants=false. When variants are enabled, keep its value only on the
  // variant rows. Existing root values seed the first row during conversion.
  if (payload.variants.length > 0) {
    for (const code of categoryVariantFields) {
      if (payload[code] !== undefined && payload.variants[0][code] === undefined) {
        payload.variants[0][code] = payload[code];
      }
      delete payload[code];
    }
  }

  // Keep the product-level stock meaningful for listings/filters.
  payload.quantity = payload.variants.reduce(
    (sum: number, v: any) => sum + clampInt(v.quantity, 0),
    0,
  );

  const allowedKeys = new Set(declaredThemes.map(normalizeKey));
  const raw = payload.variantValues;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const filtered: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (allowedKeys.has(normalizeKey(k))) filtered[k] = v;
    }
    payload.variantValues = filtered;
  } else {
    payload.variantValues = {};
  }
}

function stripRecreateMarker<T extends Record<string, any>>(payload: T): T {
  if (payload && typeof payload === "object") {
    delete (payload as any)[RECREATE_SOURCE_FIELD];
  }
  return payload;
}

async function hardDeleteProduct(
  objectId: mongoose.Types.ObjectId,
  session?: mongoose.ClientSession,
): Promise<boolean> {
  await Product.updateMany(
    { "relatedProducts.product": objectId },
    { $pull: { relatedProducts: { product: objectId } } },
    { session },
  );
  const removed = await Product.findByIdAndDelete(objectId, { session });
  return !!removed;
}

type PrepareResult =
  | {
      ok: true;
      payload: Record<string, any>;
      providedId: mongoose.Types.ObjectId | null;
    }
  | { ok: false; error: string };

async function prepareProductPayload(formData: any): Promise<PrepareResult> {
  const sanitized = preSanitizeRefs(formData ?? {});
  // Normalize related-product shapes (including Mongoose ObjectIds on merged
  // edit-request payloads) before Zod validation, which only accepts string ids.
  if (Array.isArray(sanitized.relatedProducts)) {
    sanitized.relatedProducts = normalizeRelatedProducts(sanitized.relatedProducts, {
      excludeId: sanitized._id,
    }).map((entry) => ({
      product: entry.product.toString(),
      relationshipType: entry.relationshipType,
    }));
  }
  const validated = safeValidateProductCreateOrUpdate(sanitized);
  if (!validated.success) {
    return { ok: false, error: `Validation failed: ${validated.error}` };
  }

  const data: any = { ...sanitized, ...(validated.data ?? {}) };
  const providedId = data._id ? toObjectId(data._id) : null;
  if (data._id && !providedId)
    return { ok: false, error: "Invalid product id" };

  const baseData: any = { ...data };
  delete baseData._id;
  delete baseData.normalizedBarcode;
  // Carriers belong to store shipping settings; product forms no longer own them.
  for (const key of Object.keys(baseData)) {
    if (isCarrierCode(key)) delete baseData[key];
  }

  const nextCategory = coerceRef(data.categoryId);
  const nextBrand = coerceRef(data.brand);

  if (
    nextCategory === null &&
    data.categoryId != null &&
    data.categoryId !== ""
  ) {
    return { ok: false, error: "Invalid category" };
  }
  if (nextBrand === null && data.brand != null && data.brand !== "") {
    return { ok: false, error: "Invalid brand" };
  }

  let categoryInfo: CategoryAttributeInfo | null = null;
  if (nextCategory) {
    try {
      categoryInfo = await getCategoryAttributeInfo(nextCategory.toString());
    } catch (e: any) {
      return {
        ok: false,
        error: e?.message || "Failed to load category attributes",
      };
    }

    const missing: string[] = [];
    for (const code of categoryInfo.requiredCodes) {
      const camel = normalizeKey(code);
      if (isEnabledFlag(data.hasVariants) && categoryInfo.variantFieldCodes.has(camel)) continue;
      const value = data[camel];
      const empty =
        value === undefined ||
        value === null ||
        (typeof value === "string" && !value.trim()) ||
        (Array.isArray(value) && value.length === 0);
      if (empty) missing.push(code);
    }
    if (missing.length) {
      return {
        ok: false,
        error: `Missing required fields: ${missing.join(", ")}`,
      };
    }
  }

  const payload: any = {
    ...baseData,
    status: normalizeStatus(data.status),
    updatedAt: new Date(),
  };

  if (data.translations !== undefined) {
    payload.translations = sanitizeProductTranslations(data.translations);
  }

  delete payload.brand;
  for (const key of Object.keys(payload)) {
    if (isCarrierCode(key)) delete payload[key];
  }
  delete payload.categoryId;
  delete payload[RECREATE_SOURCE_FIELD];

  if (nextCategory !== undefined) payload.categoryId = nextCategory;
  if (nextBrand !== undefined) payload.brand = nextBrand;

  if (data.name) payload.slug = generateSlug(data.name, data.department);

  const wantsVariants = isEnabledFlag(data.hasVariants);
  if (data.type && data.value) {
    if (wantsVariants) {
      // The product form moves these category fields into the variant row
      // when variants are enabled. Keep them available for that migration.
      payload.type = data.type;
      payload.value = data.value;
    } else {
      payload.productCode = normalizeProductCode({ type: data.type, value: data.value });
      delete payload.type;
      delete payload.value;
    }
  } else if (data.productCode !== undefined && !wantsVariants) {
    payload.productCode = normalizeProductCode(data.productCode);
  }
  if (!wantsVariants && payload.productCode !== undefined && payload.productCode !== null) {
    payload.productCode = normalizeProductCode(payload.productCode);
  }

  if (
    data.relatedProducts !== undefined &&
    Array.isArray(data.relatedProducts)
  ) {
    payload.relatedProducts = data.relatedProducts
      .map((rp: any) => {
        if (!rp) return null;
        const rawId = rp.id ?? rp.product?._id ?? rp.product?.id ?? rp.product;
        const product = toObjectId(rawId);
        if (!product) return null;
        return { product, relationshipType: rp.relationshipType || "" };
      })
      .filter(Boolean);
  }

  if (payload.variantValues !== undefined) {
    const normalized = normalizeVariantValuesMap(payload.variantValues);
    if (normalized) payload.variantValues = normalized;
    else delete payload.variantValues;
  }

  if (Array.isArray(payload.variantThemes)) {
    payload.variantThemes = payload.variantThemes.map((c: any) =>
      normalizeKey(String(c)),
    );
  }

  if (Array.isArray(payload.variants)) {
    payload.variants = payload.variants.map((v: any) => {
      if (!v || typeof v !== "object") return v;
      const next = { ...v };
      if (Array.isArray(next.mainImage))
        next.mainImage = next.mainImage[0] || "";
      if (Array.isArray(next.images)) next.images = next.images.filter(Boolean);
      Object.keys(next).forEach((key) => {
        const val = next[key];
        if (
          val &&
          typeof val === "object" &&
          "value" in val &&
          Object.keys(val).length <= 2
        ) {
          next[key] = (val as any).value;
        }
      });
      return next;
    });
  }

  delete payload.keyFeatures;
  delete payload.specifications;

  let existingForVariants: any = null;
  if (providedId) {
    existingForVariants = await Product.findById(providedId)
      .select("variants")
      .lean();
  }

  sanitizeVariantData(
    payload,
    categoryInfo?.variantThemeCodes ?? new Set<string>(),
    new Set([
      ...(categoryInfo?.variantFieldCodes ?? []),
      ...(categoryInfo?.variantThemeCodes ?? []),
    ]),
    (existingForVariants?.variants as any[]) ?? [],
  );

  if (payload.hasVariants === true && categoryInfo) {
    const missingVariantFields = categoryInfo.requiredCodes.filter((code) => {
      const key = normalizeKey(code);
      if (!categoryInfo!.variantFieldCodes.has(key)) return false;
      return (payload.variants ?? []).some((variant: any) => {
        const value = variant?.[key];
        return value === undefined || value === null || value === "";
      });
    });
    if (missingVariantFields.length) {
      return { ok: false, error: `Complete required variant fields: ${missingVariantFields.join(", ")}.` };
    }
  }

  for (const code of categoryInfo?.offerCodes ?? []) {
    delete payload[code];
    for (const variant of Array.isArray(payload.variants) ? payload.variants : []) {
      delete variant[code];
      if (variant.attributes && typeof variant.attributes === "object") {
        delete variant.attributes[code];
      }
    }
  }

  if (payload.hasVariants === true) {
    payload.productCode = null;
    payload.normalizedBarcode = null;
    const productCodeFields = categoryInfo?.productCodeFieldCodes ?? new Set<string>();
    const codeTypeField = [...productCodeFields].find((code) => code.toLowerCase() === "type");
    const codeValueField = [...productCodeFields].find((code) => code.toLowerCase() === "value");
    payload.variants = (payload.variants ?? []).map((variant: any) => {
      const hasCodeType = codeTypeField && variant[codeTypeField] !== undefined && variant[codeTypeField] !== "";
      const hasCodeValue = codeValueField && variant[codeValueField] !== undefined && variant[codeValueField] !== "";
      if (hasCodeType !== hasCodeValue) {
        throw new AppError("Choose both product code type and value for each variant.", 400);
      }
      const rawCode = hasCodeType && hasCodeValue
        ? { type: variant[codeTypeField!], value: variant[codeValueField!] }
        : variant.productCode ?? null;
      const productCode = normalizeProductCode(rawCode);
      const normalized = normalizedBarcode(productCode);
      return {
        ...variant,
        productCode,
        ...(normalized ? { normalizedBarcode: normalized } : { normalizedBarcode: null }),
      };
    });
    await assertVariantBarcodesAvailable(payload.variants, providedId);
  } else if (payload.productCode !== undefined && payload.productCode !== null) {
    payload.productCode = normalizeProductCode(payload.productCode);
    payload.normalizedBarcode = await assertBarcodeAvailable(payload.productCode, providedId);
  }

  let existing: any = null;
  if (providedId) {
    existing = await Product.findById(providedId)
      .select(
        "name categoryName brandName shortDescription description tags embeddingText embedding",
      )
      .lean();
  }

  let categoryName: string | undefined;
  if (nextCategory) {
    const cat = await Category.findById(nextCategory).select("name").lean();
    categoryName = String((cat as any)?.name ?? "").trim();
    payload.categoryName = categoryName;
  } else if (existing) {
    categoryName = existing.categoryName ?? "";
  }

  let brandName: string | undefined;
  if (nextBrand) {
    const Brand = mongoose.model("Brand");
    const br = await Brand.findById(nextBrand).select("name").lean();
    brandName = String((br as any)?.name ?? "").trim();
    payload.brandName = brandName;
  } else if (existing) {
    brandName = existing.brandName ?? "";
  }

  const embedSource = {
    name: payload.name ?? existing?.name ?? "",
    categoryName: categoryName ?? existing?.categoryName ?? "",
    brandName: brandName ?? existing?.brandName ?? "",
    shortDescription:
      payload.shortDescription ?? existing?.shortDescription ?? "",
    description: payload.description ?? existing?.description ?? "",
    tags: payload.tags ?? existing?.tags ?? [],
  };

  if (embedSource.name) {
    const nextEmbeddingText = buildEmbeddingText(embedSource);
    const alreadyCurrent =
      existing?.embeddingText === nextEmbeddingText &&
      Array.isArray(existing?.embedding) &&
      existing.embedding.length > 0;

    if (!alreadyCurrent) {
      const embedded = await embedProduct(embedSource);
      if (embedded) {
        payload.embedding = embedded.embedding;
        payload.embeddingText = embedded.embeddingText;
        payload.embeddingModel = embedded.embeddingModel;
        payload.embeddedAt = embedded.embeddedAt;
      }
    }
  }

  return { ok: true, payload, providedId };
}

/* ----------------------------- handlers --------------------------------- */

export async function findProductById(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  await connection();
  const product = await Product.findById(id).lean();
  if (!product) throw new AppError("Product not found", 404);
  const renderPromotions = await resolveRenderPromotions(product).catch((err) => {
    console.error("[promotions] render resolution failed", err);
    return [];
  });
  res.json({
    data: {
      ...serialize(product),
      renderPromotions,
      pricing: resolveRenderPricing(product, renderPromotions),
    },
  });
}

export async function findProducts(req: Request, res: Response): Promise<void> {
  await connection();

  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 10));
  const skip = (page - 1) * pageSize;
  const sortField = String(req.query.sort ?? "createdAt");
  const sortDir: 1 | -1 = req.query.sortDir === "asc" ? 1 : -1;

  const filter: Record<string, any> = {};
  if (req.query.status) filter.status = String(req.query.status);
  if (
    req.query.categoryId &&
    mongoose.Types.ObjectId.isValid(String(req.query.categoryId))
  ) {
    filter.categoryId = new mongoose.Types.ObjectId(
      String(req.query.categoryId),
    );
  }
  const q = String(req.query.q ?? "").trim();
  if (q) {
    // Products have no `$text` index; a text query would make every admin
    // product search fail. Match the common identifiers with a safe regex.
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(escaped, "i");
    filter.$or = [
      { name: matcher },
      { sku: matcher },
      { tags: matcher },
      { normalizedBarcode: matcher },
      { "productCode.value": matcher },
      { "variants.sku": matcher },
      { "variants.normalizedBarcode": matcher },
    ];
  }

  const sort: Record<string, any> = { [sortField]: sortDir };

  const pipeline: any[] = [
    { $match: filter },
    { $sort: sort },
    { $skip: skip },
    { $limit: pageSize },
    {
      $lookup: {
        from: "categories",
        localField: "categoryId",
        foreignField: "_id",
        as: "_cat",
      },
    },
    { $unwind: { path: "$_cat", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: "brands",
        localField: "brand",
        foreignField: "_id",
        as: "_brand",
      },
    },
    { $unwind: { path: "$_brand", preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 1,
        name: 1,
        sku: 1,
        slug: 1,
        images: 1,
        tags: 1,
        status: 1,
        quantity: 1,
        lowStockThreshold: 1,
        listPrice: 1,
        price: 1,
        createdAt: 1,
        isFeatured: 1,
        isBestseller: 1,
        bestsellerRank: 1,
        isTrending: 1,
        trendingRank: 1,
        newArrival: 1,
        metricsUpdatedAt: 1,
        ratingAverage: 1,
        ratingCount: 1,
        stats: 1,
        // Catalog editing/review surfaces need these fields; the translator
        // editor and the admin app product details read them from this list.
        hasVariants: 1,
        variants: 1,
        variantThemes: 1,
        variantValues: 1,
        productCode: 1,
        normalizedBarcode: 1,
        reviewStatus: 1,
        reviewNote: 1,
        translations: 1,
        categoryId: {
          $cond: [
            { $ifNull: ["$_cat._id", false] },
            { _id: "$_cat._id", name: "$_cat.name" },
            null,
          ],
        },
        brand: {
          $cond: [
            { $ifNull: ["$_brand._id", false] },
            { _id: "$_brand._id", name: "$_brand.name" },
            null,
          ],
        },
      },
    },
  ];

  const [rows, total] = await Promise.all([
    Product.aggregate(pipeline).exec(),
    Product.countDocuments(filter),
  ]);

  // Attach store offers for the admin product details view without replacing
  // the catalog's canonical price/quantity (unlike public storefront reads).
  await attachSellerOffers(rows as any[], undefined, {
    preserveCanonicalPricing: true,
  });

  res.json({
    data: {
      products: rows.map(serialize),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    },
  });
}

/** Admin queue for products submitted by stores for shared-catalog approval. */
export async function listProductReviewQueue(_req: Request, res: Response): Promise<void> {
  await connection();
  const products = await Product.find({
    createdBySellerId: { $ne: null },
    reviewStatus: "pending_review",
  })
    .select("+createdBySellerId")
    .populate({ path: "createdBySellerId", model: Store, select: "businessName slug" })
    .populate("brand", "name logoUrl")
    .populate("categoryId", "name slug")
    .sort({ updatedAt: -1 })
    .lean();
  res.json({ data: products.map(serialize) });
}

/** Approve a store-submitted product or return it to the owner with feedback. */
export async function reviewSellerCreatedProduct(req: Request, res: Response): Promise<void> {
  await connection();
  const id = param(req, "id");
  const action = String(req.body?.action ?? "").trim();
  const note = String(req.body?.note ?? "").trim().slice(0, 2000);
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ValidationError({ id: ["Invalid product ID."] });
  if (!["approve", "request_edits"].includes(action)) {
    throw new ValidationError({ action: ["Choose approve or request_edits."] });
  }
  if (action === "request_edits" && note.length < 3) {
    throw new ValidationError({ note: ["Add a clear note describing the changes needed."] });
  }

  const product: any = await Product.findOne({
    _id: id,
    createdBySellerId: { $ne: null },
    reviewStatus: "pending_review",
  }).select("+createdBySellerId");
  if (!product) throw new AppError("Product review request not found.", 404);

  product.reviewStatus = action === "approve" ? "approved" : "changes_requested";
  product.reviewNote = action === "approve" ? null : note;
  product.reviewedBy = req.user?.id ?? null;
  product.reviewedAt = new Date();
  product.status = action === "approve" ? "active" : "draft";
  await product.save();

  const result = await Product.findById(product._id)
    .select("+createdBySellerId")
    .populate({ path: "createdBySellerId", model: Store, select: "businessName slug" })
    .populate("brand", "name logoUrl")
    .populate("categoryId", "name slug")
    .lean();
  res.json({ data: result ? serialize(result) : null });
}

/** Admin queue for seller requests to correct an existing shared product. */
export async function listSellerProductEditRequests(_req: Request, res: Response): Promise<void> {
  await connection();
  const requests = await ProductEditRequest.find({ status: "pending_review" })
    .populate("sellerId", "businessName slug")
    .populate("productId")
    .sort({ updatedAt: -1 })
    .lean();
  res.json({ data: requests });
}

/** Apply a seller's proposed shared-product correction or return it for edits. */
export async function reviewSellerProductEditRequest(req: Request, res: Response): Promise<void> {
  await connection();
  const requestId = param(req, "requestId");
  const action = String(req.body?.action ?? "").trim();
  const note = String(req.body?.note ?? "").trim().slice(0, 2000);
  if (!mongoose.Types.ObjectId.isValid(requestId)) {
    throw new ValidationError({ requestId: ["Invalid product edit request ID."] });
  }
  if (!["approve", "request_edits"].includes(action)) {
    throw new ValidationError({ action: ["Choose approve or request_edits."] });
  }
  if (action === "request_edits" && note.length < 3) {
    throw new ValidationError({ note: ["Add a clear note describing the requested correction."] });
  }

  const editRequest: any = await ProductEditRequest.findOne({
    _id: requestId,
    status: "pending_review",
  });
  if (!editRequest) throw new AppError("Product edit request not found.", 404);

  if (action === "request_edits") {
    editRequest.status = "changes_requested";
    editRequest.reviewNote = note;
    editRequest.reviewedBy = req.user?.id ?? null;
    editRequest.reviewedAt = new Date();
    await editRequest.save();
  } else {
    const current: any = await Product.findById(editRequest.productId).lean();
    if (!current || current.status !== "active") {
      throw new AppError("The shared product is no longer active and cannot receive this edit request.", 409);
    }
    const merged = { ...current, ...editRequest.changes, _id: String(current._id) };
    const prepared = await prepareProductPayload(merged);
    if (!prepared.ok) throw new ValidationError({ _form: [prepared.error] });
    if (!prepared.providedId) throw new AppError("Unable to resolve the shared product for this request.", 409);

    const update: Record<string, any> = {
      ...prepared.payload,
      status: current.status,
      reviewStatus: current.reviewStatus ?? "approved",
    };
    delete update.createdAt;
    delete update._id;
    delete update.__v;
    update.updatedAt = new Date();
    const product = await Product.findByIdAndUpdate(
      current._id,
      { $set: update, $unset: { keyFeatures: "", specifications: "" } },
      { new: true, runValidators: true },
    );
    if (!product) throw new AppError("Shared product not found.", 404);

    editRequest.status = "approved";
    editRequest.reviewNote = null;
    editRequest.reviewedBy = req.user?.id ?? null;
    editRequest.reviewedAt = new Date();
    await editRequest.save();
  }

  const result = await ProductEditRequest.findById(editRequest._id)
    .populate("sellerId", "businessName slug")
    .populate("productId")
    .lean();
  res.json({ data: result });
}

/**
 * Sellers may edit shared product fields only after an admin requested
 * changes, and only on products introduced by their selected store.
 */
export async function updateSellerCreatedProduct(req: Request, res: Response): Promise<void> {
  await connection();
  const productId = param(req, "productId");
  const storeId = req.seller?.id;
  if (!storeId || !mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid catalog product ID."] });
  }
  const product: any = await Product.findOne({
    _id: productId,
    createdBySellerId: storeId,
    reviewStatus: "changes_requested",
  }).select("+createdBySellerId categoryId brand").lean();
  if (!product) throw new AppError("There is no product edit request for this store.", 409);

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const sets = await getCategoryAttributeSets(String(product.categoryId));
  const allowed = new Set([
    "name", "description", "shortDescription", "images", "tags", "hasVariants",
    "variantThemes", "variantValues", "variants", "productCode", "type", "value",
    "categoryId", "brand", "relatedProducts", "status",
  ]);
  const variantAllowed = new Set([
    "variantId", "_id", "productCode", "normalizedBarcode", "mainImage", "images",
  ]);
  const addFieldKeys = (groups: any[]) => {
    for (const group of groups ?? []) {
      for (const field of group.attributes ?? []) {
        if (field.isOffer === true) continue;
        const code = String(field.code ?? "");
        if (!code) continue;
        if (String(code).replace(/[^a-z0-9]/gi, "").toLowerCase() === "carrier") continue;
        allowed.add(code);
        allowed.add(normalizeKey(code));
        if (field.isVariant === true || field.isVariantAttribute === true || String(group.code ?? "").toLowerCase() === "productcode") {
          variantAllowed.add(code);
          variantAllowed.add(normalizeKey(code));
        }
      }
      addFieldKeys(group.children ?? []);
    }
  };
  for (const set of sets) addFieldKeys(set.groups);

  const safeBody: Record<string, any> = {};
  for (const [key, value] of Object.entries(body)) {
    if (allowed.has(key)) safeBody[key] = value;
  }
  safeBody._id = productId;
  safeBody.categoryId = String(product.categoryId);
  safeBody.brand = String(product.brand);
  if (Array.isArray(body.variants)) {
    safeBody.variants = body.variants.map((variant: any) => {
      if (!variant || typeof variant !== "object") return variant;
      const safeVariant: Record<string, any> = {};
      for (const [key, value] of Object.entries(variant)) {
        if (variantAllowed.has(key)) safeVariant[key] = value;
      }
      if (variant.attributes && typeof variant.attributes === "object") {
        safeVariant.attributes = Object.fromEntries(
          Object.entries(variant.attributes).filter(([key]) => variantAllowed.has(key)),
        );
      }
      return safeVariant;
    });
  }
  safeBody.status = "draft";
  safeBody.reviewStatus = "pending_review";
  safeBody.reviewNote = null;
  safeBody.reviewedBy = null;
  safeBody.reviewedAt = null;

  req.params.id = productId;
  req.body = safeBody;
  await updateProduct(req, res);
}

export async function listProducts(req: Request, res: Response): Promise<void> {
  await connection();
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const skip = Math.max(0, Number(req.query.skip) || 0);
  const sort = { createdAt: -1 as -1 };

  const query: any = {};
  const filter = req.query as any;
  if (filter.isActive !== undefined)
    query.isActive = filter.isActive === "true";
  if (filter.categoryId && mongoose.Types.ObjectId.isValid(filter.categoryId)) {
    query.categoryId = new mongoose.Types.ObjectId(filter.categoryId);
  }
  if (filter.brandId && mongoose.Types.ObjectId.isValid(filter.brandId)) {
    query.brand = new mongoose.Types.ObjectId(filter.brandId);
  }
  if (filter.search && String(filter.search).trim()) {
    query.name = { $regex: String(filter.search).trim(), $options: "i" };
  }

  const [rows, total] = await Promise.all([
    Product.find(query)
      .select("_id name price sku images")
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    Product.countDocuments(query),
  ]);

  res.json({
    data: {
      data: rows.map((p: any) => ({
        _id: p._id.toString(),
        name: p.name,
        price: p.price,
        sku: p.sku,
        image: Array.isArray(p.images) ? (p.images[0] ?? "") : "",
      })),
      total,
      limit,
      skip,
    },
  });
}

export async function getProductFilterCategories(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const rows = await Product.aggregate([
    { $match: { categoryId: { $ne: null } } },
    { $group: { _id: "$categoryId" } },
    {
      $lookup: {
        from: "categories",
        localField: "_id",
        foreignField: "_id",
        as: "cat",
      },
    },
    { $unwind: { path: "$cat", preserveNullAndEmptyArrays: true } },
    { $project: { _id: 0, id: { $toString: "$_id" }, name: "$cat.name" } },
    { $match: { name: { $ne: null } } },
    { $sort: { name: 1 } },
  ]);
  res.json({ data: rows });
}

export async function createProduct(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const rawSourceId =
    req.body && typeof req.body === "object"
      ? req.body[RECREATE_SOURCE_FIELD]
      : undefined;

  const prepared = await prepareProductPayload(req.body);
  if (!prepared.ok) throw new ValidationError({ _form: [prepared.error] });

  if (prepared.providedId) {
    throw new ValidationError({
      _id: [
        "Cannot create a product with an existing _id. Use updateProduct instead.",
      ],
    });
  }

  const now = new Date();
  const payload: Record<string, any> = stripRecreateMarker({
    ...prepared.payload,
    createdAt: now,
    updatedAt: now,
  });

  let sourceObjectId: mongoose.Types.ObjectId | null = null;
  if (typeof rawSourceId === "string" && HEX_24.test(rawSourceId.trim())) {
    sourceObjectId = new mongoose.Types.ObjectId(rawSourceId.trim());
  }
  payload.normalizedBarcode = await assertBarcodeAvailable(
    payload.productCode,
    sourceObjectId,
  );

  let usedTransaction = false;
  let deletedSourceId: string | null = null;
  let product: any = null;

  try {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        if (sourceObjectId) {
          await hardDeleteProduct(sourceObjectId, session);
          deletedSourceId = sourceObjectId.toString();
        }
        const doc = new Product(payload);
        product = await doc.save({ session });
      });
      usedTransaction = true;
    } finally {
      await session.endSession();
    }
  } catch (txError: any) {
    const msg = String(txError?.message ?? "");
    const txUnsupported =
      /Transaction numbers are only allowed/i.test(msg) ||
      /replica set/i.test(msg) ||
      /mongos/i.test(msg) ||
      txError?.codeName === "IllegalOperation" ||
      txError?.code === 20;

    if (!txUnsupported) throw txError;
    console.warn(
      "[createProduct] Transactions unavailable — running sequentially.",
    );
  }

  if (!usedTransaction) {
    if (sourceObjectId) {
      const removed = await hardDeleteProduct(sourceObjectId);
      if (removed) deletedSourceId = sourceObjectId.toString();
    }
    const doc = new Product(payload);
    product = await doc.save();
  }

  if (!product)
    throw new AppError("Failed to create product (no document returned)", 500);

  res.status(201).json({
    success: true,
    data: {
      product: serialize(product),
      ...(deletedSourceId ? { deletedSourceId } : {}),
    },
  });
}

export async function updateProduct(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!id) throw new ValidationError({ id: ["Product ID required"] });
  const objectId = toObjectId(id);
  if (!objectId) throw new ValidationError({ id: ["Invalid product ID"] });

  await connection();

  const prepared = await prepareProductPayload(req.body);
  if (!prepared.ok) throw new ValidationError({ _form: [prepared.error] });

  const payload = stripRecreateMarker({ ...prepared.payload });
  delete payload.createdAt;
  delete payload._id;
  delete payload.__v;
  payload.updatedAt = new Date();

  if (payload.productCode !== undefined) {
    payload.productCode = normalizeProductCode(payload.productCode);
    payload.normalizedBarcode = await assertBarcodeAvailable(payload.productCode, objectId);
  } else {
    delete payload.normalizedBarcode;
  }
  if (payload.brand === undefined) delete payload.brand;
  if (payload.categoryId === undefined) delete payload.categoryId;
  if (payload.carrier === undefined) delete payload.carrier;

  const reviewState: any = await Product.findById(objectId).select("reviewStatus").lean();
  if (!reviewState) throw new AppError("Product not found", 404);
  if (
    ["pending_review", "changes_requested"].includes(String(reviewState.reviewStatus)) &&
    payload.status === "active"
  ) {
    throw new AppError("Approve this store-submitted product from the product review queue.", 409);
  }

  const product = await Product.findByIdAndUpdate(
    objectId,
    { $set: payload, $unset: { keyFeatures: "", specifications: "" } },
    { new: true, runValidators: true },
  );
  if (!product) throw new AppError("Product not found", 404);

  res.json({ success: true, data: serialize(product) });
}

export async function updateProductCategory(
  req: Request,
  res: Response,
): Promise<void> {
  const productId = param(req, "id");
  const categoryId = (req.body?.categoryId ?? null) as string | null;
  if (!productId) throw new ValidationError({ id: ["Product ID required"] });

  const pid = toObjectId(productId);
  if (!pid) throw new ValidationError({ id: ["Invalid product ID"] });
  if (!categoryId)
    throw new ValidationError({ categoryId: ["Category is required"] });

  const nextCategory = toObjectId(categoryId);
  if (!nextCategory)
    throw new ValidationError({ categoryId: ["Invalid category ID"] });

  await connection();
  const category = await Category.findById(nextCategory).select("_id");
  if (!category) throw new AppError("Category not found", 404);

  const product = await Product.findByIdAndUpdate(
    pid,
    { $set: { categoryId: nextCategory, updatedAt: new Date() } },
    { new: true },
  );
  if (!product) throw new AppError("Product not found", 404);

  res.json({ success: true, data: serialize(product) });
}

export async function updateProductStatus(
  req: Request,
  res: Response,
): Promise<void> {
  const productId = param(req, "id");
  const status = req.body?.status as string | undefined;
  if (!productId) throw new ValidationError({ id: ["Product ID required"] });
  const pid = toObjectId(productId);
  if (!pid) throw new ValidationError({ id: ["Invalid product ID"] });

  const normalized = String(status ?? "")
    .trim()
    .toLowerCase();
  if (
    normalized !== "active" &&
    normalized !== "inactive" &&
    normalized !== "draft"
  ) {
    throw new ValidationError({ status: ["Invalid status"] });
  }

  await connection();
  const current: any = await Product.findById(pid).select("reviewStatus").lean();
  if (!current) throw new AppError("Product not found", 404);
  if (normalized === "active" && ["pending_review", "changes_requested"].includes(String(current.reviewStatus))) {
    throw new AppError("Approve this store-submitted product from the product review queue.", 409);
  }
  const product = await Product.findByIdAndUpdate(
    pid,
    { $set: { status: normalized, updatedAt: new Date() } },
    { new: true },
  );
  if (!product) throw new AppError("Product not found", 404);
  res.json({ success: true, data: serialize(product) });
}

export async function recreateProduct(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  const draftKey = (req.body?.draftKey ?? NEW_PRODUCT_DRAFT_KEY) as string;
  if (!id) throw new ValidationError({ id: ["Product ID required"] });
  if (!draftKey)
    throw new ValidationError({ draftKey: ["Draft key required"] });

  const objectId = toObjectId(id);
  if (!objectId) throw new ValidationError({ id: ["Invalid product ID"] });

  await connection();
  const original: any = await Product.findById(objectId).lean();
  if (!original) throw new AppError("Product not found", 404);

  const draftData: any = { ...original };
  delete draftData._id;
  delete draftData.__v;
  delete draftData.createdAt;
  delete draftData.updatedAt;
  delete draftData.keyFeatures;
  delete draftData.specifications;
  delete draftData.slug;

  const brandId = coerceRef(original.brand);
  const categoryId = coerceRef(original.categoryId);
  draftData.brand = brandId ? brandId.toString() : "";
  draftData.categoryId = categoryId ? categoryId.toString() : "";
  for (const key of Object.keys(draftData)) {
    if (isCarrierCode(key)) delete draftData[key];
  }

  draftData.productCode = sanitizeProductCode(original.productCode);

  if (Array.isArray(draftData.relatedProducts)) {
    draftData.relatedProducts = draftData.relatedProducts
      .map((rp: any) => {
        const pid = coerceRef(rp?.product);
        if (!pid) return null;
        return {
          product: pid.toString(),
          relationshipType: rp?.relationshipType || "",
        };
      })
      .filter(Boolean);
  }

  draftData.status = "draft";
  draftData.reviewsRatings = [];
  draftData[RECREATE_SOURCE_FIELD] = id;

  await saveProductDraftForUser(req.user!.id, draftKey, draftData);

  res.json({
    success: true,
    data: { sourceProductId: id, draftKey },
  });
}

export async function deleteProduct(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!id) throw new ValidationError({ id: ["Product ID required"] });
  const objectId = toObjectId(id);
  if (!objectId) throw new ValidationError({ id: ["Invalid product ID"] });

  await connection();
  const product = await Product.findById(objectId);
  if (!product) throw new AppError("Product not found", 404);

  await Product.updateMany(
    { "relatedProducts.product": objectId },
    { $pull: { relatedProducts: { product: objectId } } },
  );
  await Product.findByIdAndDelete(objectId);

  res.json({ success: true, data: "Product deleted successfully" });
}

export async function deleteProductImages(
  req: Request,
  res: Response,
): Promise<void> {
  const productId = (req.query.productId as string | undefined) ?? undefined;
  const imageUrl = (req.query.imageUrl as string | undefined) ?? undefined;

  if (!productId && !imageUrl) {
    throw new ValidationError({ _form: ["productId or imageUrl required"] });
  }

  const deleteFromStorage = async (url: string) => {
    try {
      await deleteS3Object(url);
    } catch (e) {
      console.warn("Failed to delete image from storage:", e);
    }
  };

  await connection();

  if (productId && mongoose.isValidObjectId(productId)) {
    const product = await Product.findById(productId);
    if (!product) throw new AppError("Product not found", 404);

    if (!imageUrl)
      throw new ValidationError({ imageUrl: ["Image URL required"] });

    const images = product.images || [];
    if (!images.includes(imageUrl)) {
      throw new AppError("Image URL not found in product", 404);
    }

    await deleteFromStorage(imageUrl);
    product.images = images.filter((u: string) => u !== imageUrl);
    await product.save();

    res.json({ success: true, data: serialize(product) });
    return;
  }

  if (imageUrl) {
    await deleteFromStorage(imageUrl);
    res.json({ success: true, data: "Image deleted from storage" });
    return;
  }

  throw new ValidationError({ _form: ["Invalid parameters"] });
}

export async function updateProductQuantity(
  req: Request,
  res: Response,
): Promise<void> {
  const productId = param(req, "id");
  const quantity = Number(req.body?.quantity);
  if (!productId) throw new ValidationError({ id: ["Product ID required"] });
  const pid = toObjectId(productId);
  if (!pid) throw new ValidationError({ id: ["Invalid product ID"] });

  if (
    !Number.isFinite(quantity) ||
    quantity < 0 ||
    !Number.isInteger(quantity)
  ) {
    throw new ValidationError({
      quantity: ["Quantity must be a non-negative whole number"],
    });
  }

  await connection();
  const existing = await Product.findById(pid)
    .select("hasVariants variants")
    .lean();
  if (!existing) throw new AppError("Product not found", 404);
  if (
    existing.hasVariants === true &&
    Array.isArray(existing.variants) &&
    existing.variants.length > 0
  ) {
    throw new ValidationError({
      quantity: [
        "This product has variants. Update variant stock from Inventory.",
      ],
    });
  }
  const product = await Product.findByIdAndUpdate(
    pid,
    { $set: { quantity, updatedAt: new Date() } },
    { new: true },
  );
  if (!product) throw new AppError("Product not found", 404);
  res.json({ success: true, data: serialize(product) });
}

export async function updateProductStockLevel(
  req: Request,
  res: Response,
): Promise<void> {
  const productId = param(req, "id");
  const quantity = Number(req.body?.quantity);
  const lowStockThreshold = Number(req.body?.lowStockThreshold);
  if (!productId) throw new ValidationError({ id: ["Product ID required"] });
  const pid = toObjectId(productId);
  if (!pid) throw new ValidationError({ id: ["Invalid product ID"] });

  if (
    !Number.isFinite(quantity) ||
    quantity < 0 ||
    !Number.isInteger(quantity)
  ) {
    throw new ValidationError({
      quantity: ["Quantity must be a non-negative whole number"],
    });
  }
  if (
    !Number.isFinite(lowStockThreshold) ||
    lowStockThreshold < 0 ||
    !Number.isInteger(lowStockThreshold)
  ) {
    throw new ValidationError({
      lowStockThreshold: [
        "Low-stock threshold must be a non-negative whole number",
      ],
    });
  }

  await connection();
  const existing = await Product.findById(pid)
    .select("hasVariants variants")
    .lean();
  if (!existing) throw new AppError("Product not found", 404);
  if (
    existing.hasVariants === true &&
    Array.isArray(existing.variants) &&
    existing.variants.length > 0
  ) {
    throw new ValidationError({
      quantity: [
        "This product has variants. Update variant stock from Inventory.",
      ],
    });
  }
  const product = await Product.findByIdAndUpdate(
    pid,
    { $set: { quantity, lowStockThreshold, updatedAt: new Date() } },
    { new: true },
  );
  if (!product) throw new AppError("Product not found", 404);
  res.json({ success: true, data: serialize(product) });
}

export async function getCategoryProductCounts(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const rows = await Product.aggregate([
    { $match: { categoryId: { $ne: null } } },
    { $group: { _id: "$categoryId", count: { $sum: 1 } } },
  ]);
  const map: Record<string, number> = {};
  for (const r of rows) {
    if (r && r._id) map[String(r._id)] = Number(r.count) || 0;
  }
  res.json({ data: map });
}
