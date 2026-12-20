import type { Request, Response } from "express";
import mongoose from "mongoose";
import slugify from "slugify";
import { randomBytes } from "node:crypto";
import Store from "../models/Store.js";
import User from "../models/User.js";
import SellerListing from "../models/SellerListing.js";
import ProductEditRequest from "../models/ProductEditRequest.js";
import SellerBrandRequest from "../models/SellerBrandRequest.js";
import Product from "../models/Product.js";
import Brand from "../models/Brand.js";
import Category from "../models/Category.js";
import Carrier from "../models/Carrier.js";
import Order from "../models/Order.js";
import SellerPayoutBatch from "../models/SellerPayoutBatch.js";
import { connection } from "../config/db.js";
import {
  AppError,
  ForbiddenError,
  ValidationError,
} from "../middleware/error.middleware.js";
import { isValidBarcode } from "../utils/barcode.js";
import { normalizeRelatedProducts } from "../utils/related-products.js";
import { getCategoryAttributeSets } from "../utils/category-inheritance.js";
import { deductOrderItem, releaseOrderItem, restockOrderItem } from "../utils/inventory.js";
import { signToken } from "../utils/jwt.js";
import { cookieOptions, resolveAudience, sessionCookieName } from "../utils/auth-cookies.js";
import type { AppRole } from "../types/auth.js";
import {
  expireUnconfirmedSellerFulfillments,
  refreshSellerOrderTotals,
} from "../utils/seller-fulfillment.js";
import { isMonetbilDisbursementConfigured } from "../utils/monetbil.js";
import { recordOrderIncome } from "../utils/order-service.js";
import { sellerPayoutEligibleAt } from "../utils/return-window.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function clean(value: unknown, max = 300): string {
  return String(value ?? "").trim().slice(0, max);
}

function slug(value: string): string {
  return slugify(value, { lower: true, strict: true }).slice(0, 70) || "seller";
}

async function assignSellerRole(
  userId: unknown,
  req: Request,
  res: Response,
): Promise<void> {
  const owner: any = await User.findById(userId).select("role name email image");
  // Keep staff permissions intact if a staff account also owns a store.
  if (owner?.role === "customer") {
    owner.role = "seller";
    await owner.save();
  }
  if (!owner || owner.role !== "seller" || req.user?.role === "seller") return;

  const token = signToken({
    sub: String(owner._id),
    role: owner.role as AppRole,
    email: owner.email,
    name: owner.name ?? null,
    image: owner.image ?? null,
  });
  res.cookie(sessionCookieName(resolveAudience(req)), token, cookieOptions());
  if (req.user) req.user.role = "seller";
}

type BarcodeType = "EAN" | "UPC" | "ISBN";

function normalizeBarcode(type: unknown, value: unknown): {
  type: BarcodeType;
  value: string;
  normalized: string;
} {
  const codeType = String(type ?? "").toUpperCase() as BarcodeType;
  const raw = clean(value, 40);
  const digits = raw.replace(/\D/g, "");
  const validatorType =
    codeType === "EAN" ? "EAN-13" : codeType === "UPC" ? "UPC-A" : "ISBN-13";
  if (!["EAN", "UPC", "ISBN"].includes(codeType)) {
    throw new ValidationError({ productCode: ["Choose EAN, UPC, or ISBN."] });
  }
  if (!isValidBarcode(digits, validatorType)) {
    throw new ValidationError({ productCode: ["Enter a valid barcode."] });
  }
  return {
    type: codeType,
    value: digits,
    // UPC-A and its zero-prefixed EAN-13 representation identify the same GTIN.
    normalized: digits.length === 12 ? `0${digits}` : digits,
  };
}

async function findProductByBarcode(
  normalized: string,
  raw: string,
  includeHidden = false,
  ownerStoreId?: string,
) {
  const aliases = [raw, normalized];
  if (normalized.length === 13 && normalized.startsWith("0")) {
    aliases.push(normalized.slice(1));
  }
  const filter: Record<string, any> = {
    $or: [
      { normalizedBarcode: normalized },
      { "productCode.value": { $in: [...new Set(aliases)] } },
      { "variants.normalizedBarcode": normalized },
      { "variants.productCode.value": { $in: [...new Set(aliases)] } },
    ],
  };
  if (!includeHidden) {
    if (ownerStoreId && mongoose.Types.ObjectId.isValid(ownerStoreId)) {
      // Owners can find their own pending products to add/manage an offer
      // before admin approval; everyone else only sees active products.
      filter.$and = [
        {
          $or: [
            { status: "active" },
            { createdBySellerId: new mongoose.Types.ObjectId(ownerStoreId) },
          ],
        },
      ];
    } else {
      filter.status = "active";
    }
  }
  const product: any = await Product.findOne(filter)
    .select("+createdBySellerId")
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .lean();
  if (!product) return null;
  product.matchedVariant = (product.variants ?? []).find((variant: any) =>
    variant.normalizedBarcode === normalized || aliases.includes(variant.productCode?.value),
  ) ?? null;
  return product;
}

function sellerId(req: Request): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(req.seller!.id);
}

function formKey(code: string): string {
  return String(code ?? "").replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

/** Category attribute code variants (`relatedProducts`, `related_products`). */
function isRelatedProductsField(field: any): boolean {
  return [field?.formCode, field?.code].some(
    (key) => String(key ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "relatedproducts",
  );
}

async function getCategoryFields(categoryId: string): Promise<any[]> {
  const sets = await getCategoryAttributeSets(categoryId);
  const out: any[] = [];
  const walk = (groups: any[]) => {
    for (const group of groups ?? []) {
      for (const attribute of group.attributes ?? []) {
        // Category property sets can contain malformed/legacy entries without
        // a code; skip them instead of crashing product creation with a
        // "reading 'replace'" error.
        if (!attribute?.code) continue;
        out.push({ ...attribute, groupCode: group.code, formCode: formKey(attribute.code) });
      }
      walk(group.children ?? []);
    }
  };
  for (const set of sets) walk(set.groups);
  return out;
}

async function getOfferAttributes(categoryId: string): Promise<any[]> {
  return (await getCategoryFields(categoryId)).filter((attribute) => attribute.isOffer === true);
}

function isCatalogIdentifierField(field: any): boolean {
  if (field?.isOffer === true) return false;
  const key = `${field?.code ?? ""} ${field?.formCode ?? ""} ${field?.name ?? ""}`
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return key.includes("mpn") || key.includes("model") || key.includes("partnumber");
}

async function findCatalogProductsByIdentifiers(
  categoryId: string,
  brandId: string,
  fields: any[],
  productAttributes: unknown,
  variants: unknown,
): Promise<any[]> {
  const identifierFields = fields.filter(isCatalogIdentifierField);
  const queries: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const readValues = (input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return {};
    return input as Record<string, unknown>;
  };
  const addValues = (input: unknown) => {
    const source = readValues(input);
    for (const field of identifierFields) {
      const key = String(field.formCode ?? formKey(field.code));
      const raw = source[key] ?? source[field.code];
      if (raw === undefined || raw === null || raw === "") continue;
      const value = clean(raw, 300);
      const dedupeKey = `${key.toLowerCase()}:${value.toLowerCase()}`;
      if (!value || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const safeKey = /^[A-Za-z][A-Za-z0-9_]*$/.test(key) ? key : null;
      if (!safeKey) continue;
      const matcher = new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
      const exactValues: Array<string | number> = [value];
      const numericValue = Number(value);
      if (value.trim() && Number.isFinite(numericValue) && String(numericValue) === value.trim()) {
        exactValues.push(numericValue);
      }
      const fieldPaths = [
        safeKey,
        `attributes.${safeKey}`,
        `variants.${safeKey}`,
        `variants.attributes.${safeKey}`,
      ];
      queries.push({
        $or: [
          ...fieldPaths.map((path) => ({ [path]: matcher })),
          ...fieldPaths.map((path) => ({ [path]: { $in: exactValues } })),
        ],
      });
    }
  };

  addValues(productAttributes);
  for (const variant of Array.isArray(variants) ? variants : []) {
    addValues((variant as any)?.attributes ?? variant);
  }
  if (queries.length === 0) return [];

  const filter: Record<string, any> = {
    brand: new mongoose.Types.ObjectId(brandId),
    categoryId: new mongoose.Types.ObjectId(categoryId),
    status: { $ne: "inactive" },
    $or: queries,
  };
  return Product.find(filter)
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .limit(10)
    .lean();
}

async function respondWithCatalogMatch(
  req: Request,
  res: Response,
  matched: any,
  message: string,
): Promise<void> {
  const product: any = await Product.findById(matched._id)
    .select("+createdBySellerId")
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .lean();
  const listing = await SellerListing.findOne({
    sellerId: sellerId(req),
    productId: matched._id,
  }).lean();
  res.status(409).json({
    error: message,
    data: {
      product: product ?? matched,
      listing,
      alreadyListed: Boolean(listing),
      canList:
        (product ?? matched).status === "active" ||
        String((product ?? matched).createdBySellerId ?? "") ===
          String(sellerId(req)),
    },
  });
}

function sanitizeAttributeValues(input: unknown, fields: any[]): Record<string, unknown> {
  const source = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const values: Record<string, unknown> = {};
  const reserved = new Set([
    "name", "categoryId", "brand", "productCode", "normalizedBarcode",
    "price", "listPrice", "quantity", "reserved", "variants", "variantId",
    "relatedProducts", "carrier",
  ]);
  for (const field of fields) {
    const key = String(field.formCode ?? formKey(field.code));
    // Related products are normalized separately as { product, relationshipType }
    // instead of being stringified into category attribute values.
    if (reserved.has(key) || isRelatedProductsField(field)) continue;
    const value = source[key] ?? source[field.code];
    if (value === undefined || value === null || value === "") continue;
    if (field.type === "number") {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) throw new ValidationError({ [key]: [`${field.name} must be a number.`] });
      values[key] = numeric;
    } else if (field.type === "boolean" || field.type === "checkbox") {
      values[key] = value === true || value === "true" || value === 1;
    } else if (Array.isArray(value)) {
      values[key] = value.slice(0, 50).map((item) => clean(item, 300));
    } else {
      values[key] = clean(value, 1000);
    }
  }
  const missing = fields
    .filter((field) => field.isRequired && !isRelatedProductsField(field) && (values[formKey(field.code)] === undefined || values[formKey(field.code)] === ""))
    .map((field) => field.name);
  if (missing.length) throw new ValidationError({ _form: [`Complete required product fields: ${missing.join(", ")}.`] });
  return values;
}

function sanitizeOfferValues(
  input: unknown,
  fields: any[],
  variantRow: boolean,
  hasVariants: boolean,
): Record<string, unknown> {
  const source = input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {};
  const allowed = fields.filter((field) => {
    const key = String(field.formCode ?? formKey(field.code));
    if (["price", "quantity"].includes(key)) return false;
    return variantRow
      ? field.isVariantAttribute === true
      : !hasVariants || field.isVariantAttribute !== true;
  });
  const values: Record<string, unknown> = {};
  for (const field of allowed) {
    const key = String(field.formCode);
    const value = source[key] ?? source[field.code];
    if (value === undefined || value === null || value === "") continue;
    if (field.type === "number") {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw new ValidationError({ [key]: [`${field.name} must be a number.`] });
      }
      values[key] = numeric;
    } else if (field.type === "boolean") {
      values[key] = value === true || value === "true" || value === 1;
    } else if (Array.isArray(value)) {
      values[key] = value.slice(0, 50).map((item) => clean(item, 300));
    } else {
      values[key] = clean(value, 1000);
    }
  }
  const missing = allowed
    .filter((field) => field.isRequired && (values[field.formCode] === undefined || values[field.formCode] === ""))
    .map((field) => field.name);
  if (missing.length) {
    throw new ValidationError({ _form: [`Complete required seller offer fields: ${missing.join(", ")}.`] });
  }
  return values;
}

async function validateStoreCarrierValues(
  storeId: mongoose.Types.ObjectId,
  fields: any[],
  values: Record<string, unknown>,
): Promise<void> {
  const carrierField = fields.find(
    (field) => String(field.code ?? "").toLowerCase() === "carrier" ||
      String(field.formCode ?? "").toLowerCase() === "carrier",
  );
  if (!carrierField) return;

  const key = String(carrierField.formCode ?? formKey(carrierField.code));
  const raw = values[key] ?? values[carrierField.code];
  if (raw === undefined || raw === null || raw === "") return;
  const ids = [...new Set((Array.isArray(raw) ? raw : [raw]).map((value) => String(value)))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new ValidationError({ [key]: ["Select a carrier created by your store."] });
  }
  const count = await Carrier.countDocuments({
    _id: { $in: ids },
    storeId,
  });
  if (count !== ids.length) {
    throw new ValidationError({ [key]: ["Select a carrier created by your store."] });
  }
}

/* ------------------------- seller setup --------------------------- */

export async function getMySeller(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!req.user || !["customer", "seller", "admin"].includes(req.user.role)) {
    throw new ForbiddenError("A store account is required to access store details.");
  }
  const requestedId = clean(req.query.storeId ?? req.get("x-seller-store-id"), 40);
  const filter: Record<string, unknown> = { ownerUserId: req.user!.id };
  if (requestedId) {
    if (!mongoose.Types.ObjectId.isValid(requestedId)) {
      throw new ValidationError({ storeId: ["Invalid store ID."] });
    }
    filter._id = new mongoose.Types.ObjectId(requestedId);
  }
  const seller: any = await Store.findOne(filter).sort({ createdAt: 1 });
  // Older store records may still be pending from the manual workflow. Make
  // them active on the owner's next seller portal visit.
  if (seller?.status === "pending") {
    seller.status = "approved";
    seller.statusNote = null;
    seller.statusHistory = seller.statusHistory ?? [];
    seller.statusHistory.push({
      status: "approved",
      changedBy: new mongoose.Types.ObjectId(req.user!.id),
      at: new Date(),
      note: "Legacy store activated automatically.",
    });
    await seller.save();
  }
  if (seller?.status === "approved" || seller?.status === "suspended") {
    await assignSellerRole(req.user!.id, req, res);
  }
  res.json({ data: seller });
}

export async function listMyStores(req: Request, res: Response): Promise<void> {
  await connection();
  if (!req.user || !["customer", "seller", "admin"].includes(req.user.role)) {
    throw new ForbiddenError("A store account is required to access your stores.");
  }
  const stores = await Store.find({ ownerUserId: req.user!.id })
    .select("businessName legalName slug email phone status statusNote setupCompletedAt pickupAddress deliveryRegions createdAt updatedAt")
    .sort({ createdAt: 1 })
    .lean();
  res.json({ data: stores });
}

export async function createMyStore(req: Request, res: Response): Promise<void> {
  await connection();
  if (!["customer", "seller", "admin"].includes(req.user?.role ?? "")) {
    throw new ForbiddenError("A store account is required to create a store.");
  }
  const businessName = clean(req.body?.businessName, 120);
  if (businessName.length < 2) {
    throw new ValidationError({ businessName: ["Store name must be at least 2 characters."] });
  }
  const owner = await User.findById(req.user!.id).select("role email");
  if (!owner) throw new AppError("User no longer exists.", 401);
  const baseSlug = slug(businessName);
  const seller = await Store.create({
    ownerUserId: owner._id,
    businessName,
    slug: `${baseSlug}-${randomBytes(3).toString("hex")}`,
    email: clean(req.body?.email ?? owner.email, 200).toLowerCase(),
    status: "draft",
    setupCompletedAt: null,
    deliveryFee: 0,
    deliveryRegions: [],
    estimatedDeliveryDays: 3,
    statusHistory: [],
  } as any);
  await assignSellerRole(req.user!.id, req, res);
  res.status(201).json({ data: seller.toJSON() });
}

export async function updateMyStoreDetails(req: Request, res: Response): Promise<void> {
  await connection();
  if (!["customer", "seller", "admin"].includes(req.user?.role ?? "")) {
    throw new ForbiddenError("A store account is required to manage stores.");
  }
  const storeId = param(req, "storeId");
  if (!mongoose.Types.ObjectId.isValid(storeId)) {
    throw new ValidationError({ storeId: ["Invalid store ID."] });
  }
  const seller: any = await Store.findOne({ _id: storeId, ownerUserId: req.user!.id });
  if (!seller) throw new AppError("Store not found.", 404);
  if (seller.status === "suspended") {
    throw new AppError("This store is suspended. Contact Novaorizon support before changing its account details.", 403);
  }

  const body = req.body ?? {};
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const businessName = has("businessName") ? clean(body.businessName, 120) : clean(seller.businessName, 120);
  const legalName = has("legalName") ? clean(body.legalName, 160) : clean(seller.legalName, 160);
  const phone = has("phone") ? clean(body.phone, 40) : clean(seller.phone, 40);
  const email = has("email") ? clean(body.email, 200).toLowerCase() : clean(seller.email ?? req.user?.email, 200).toLowerCase();
  const currentPickup = seller.pickupAddress ?? {};
  const pickupAddress = has("pickupAddress")
    ? {
        street: clean(body.pickupAddress?.street, 240),
        city: clean(body.pickupAddress?.city, 100),
        region: clean(body.pickupAddress?.region, 100),
        country: clean(body.pickupAddress?.country, 2).toUpperCase(),
      }
    : {
        street: clean(currentPickup.street, 240),
        city: clean(currentPickup.city, 100),
        region: clean(currentPickup.region, 100),
        country: clean(currentPickup.country, 2).toUpperCase(),
      };
  const deliveryRegions: string[] = has("deliveryRegions")
    ? (Array.isArray(body.deliveryRegions)
        ? Array.from(new Set<string>(body.deliveryRegions.map((value: unknown) => clean(value, 100)).filter(Boolean)))
        : [])
    : (seller.deliveryRegions ?? []);
  const deliveryFee = has("deliveryFee") ? Number(body.deliveryFee) : Number(seller.deliveryFee ?? 0);
  const freeDeliveryThreshold = has("freeDeliveryThreshold")
    ? (body.freeDeliveryThreshold === "" || body.freeDeliveryThreshold == null ? null : Number(body.freeDeliveryThreshold))
    : (seller.freeDeliveryThreshold ?? null);
  const estimatedDeliveryDays = has("estimatedDeliveryDays")
    ? Number(body.estimatedDeliveryDays)
    : Number(seller.estimatedDeliveryDays ?? 3);
  const deliveryInstructions = has("deliveryInstructions")
    ? (clean(body.deliveryInstructions, 1000) || null)
    : (seller.deliveryInstructions ?? null);
  const errors: Record<string, string[] | undefined> = {
    businessName: businessName ? undefined : ["Store name is required."],
    legalName: legalName ? undefined : ["Legal business name is required."],
    phone: phone ? undefined : ["Phone number is required."],
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? undefined : ["A valid contact email is required."],
    pickupAddress: pickupAddress.street && pickupAddress.city && pickupAddress.region && pickupAddress.country.length === 2
      ? undefined
      : ["Complete pickup address and two-letter country code are required."],
    deliveryRegions: has("deliveryRegions") && deliveryRegions.length === 0 ? ["Add at least one delivery region."] : undefined,
    deliveryFee: Number.isFinite(deliveryFee) && deliveryFee >= 0 ? undefined : ["Delivery fee must be zero or greater."],
    freeDeliveryThreshold: freeDeliveryThreshold === null || (Number.isFinite(freeDeliveryThreshold) && freeDeliveryThreshold >= 0)
      ? undefined
      : ["Free delivery threshold must be zero or greater."],
    estimatedDeliveryDays: Number.isInteger(estimatedDeliveryDays) && estimatedDeliveryDays >= 1 && estimatedDeliveryDays <= 90
      ? undefined
      : ["Estimated delivery days must be between 1 and 90."],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);

  const owner: any = await User.findById(req.user!.id).select("role email isVerified");
  if (!owner) throw new AppError("User no longer exists.", 401);
  seller.businessName = businessName;
  seller.legalName = legalName;
  seller.phone = phone;
  seller.email = email;
  if (has("website")) seller.website = clean(body.website, 300) || null;
  if (has("registrationNumber")) seller.registrationNumber = clean(body.registrationNumber, 100) || null;
  seller.pickupAddress = pickupAddress;
  seller.deliveryFee = deliveryFee;
  seller.freeDeliveryThreshold = freeDeliveryThreshold;
  seller.deliveryRegions = deliveryRegions;
  seller.estimatedDeliveryDays = estimatedDeliveryDays;
  seller.deliveryInstructions = deliveryInstructions;
  seller.setupCompletedAt = new Date();
  seller.statusNote = null;
  seller.slug = `${slug(businessName)}-${String(seller._id).slice(-6)}`;

  if (owner.isVerified) {
    seller.status = "approved";
    seller.statusHistory = seller.statusHistory ?? [];
    seller.statusHistory.push({
      status: "approved",
      changedBy: new mongoose.Types.ObjectId(req.user!.id),
      at: new Date(),
      note: "Store activated automatically after setup validation.",
    });
  } else {
    seller.status = "draft";
  }
  await seller.save();
  await assignSellerRole(req.user!.id, req, res);
  res.json({ data: seller.toJSON() });
}

export async function applyAsSeller(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!["customer", "seller", "admin"].includes(req.user?.role ?? "")) {
    throw new ForbiddenError("A store account is required to set up a store.");
  }
  const requestedId = clean(req.body?.storeId ?? req.get("x-seller-store-id"), 40);
  let seller: any = null;
  if (requestedId) {
    if (!mongoose.Types.ObjectId.isValid(requestedId)) throw new ValidationError({ storeId: ["Invalid store ID."] });
    seller = await Store.findOne({ _id: requestedId, ownerUserId: req.user!.id }).select("_id businessName");
  } else {
    seller = await Store.findOne({ ownerUserId: req.user!.id }).sort({ createdAt: 1 }).select("_id businessName");
  }
  if (!seller) {
    const businessName = clean(req.body?.businessName, 120) || "My Store";
    seller = await Store.create({
      ownerUserId: req.user!.id,
      businessName,
      slug: `${slug(businessName)}-${randomBytes(3).toString("hex")}`,
      email: clean(req.body?.email ?? req.user?.email, 200).toLowerCase(),
      status: "draft",
    } as any);
  }
  req.params.storeId = String(seller._id);
  await updateMyStoreDetails(req, res);
}

/* ----------------------- seller listings ----------------------- */

export async function listMyListings(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const listings = await SellerListing.find({ sellerId: sellerId(req) })
    .populate("productId", "name sku slug images productCode normalizedBarcode brand categoryId status reviewStatus reviewNote hasVariants variantThemes variantValues variants +createdBySellerId")
    .sort({ updatedAt: -1 })
    .lean();
  res.json({ data: listings.map((listing: any) => ({
    ...listing,
    createdByCurrentStore: String(listing.productId?.createdBySellerId ?? "") === String(req.seller!.id),
  })) });
}

/** Search the shared catalog by name, product code, SKU, MPN or model. */
export async function searchSellerCatalog(req: Request, res: Response): Promise<void> {
  await connection();
  const query = clean(req.query.q, 120);
  if (query.length < 2) {
    res.json({ data: [] });
    return;
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(escaped, "i");
  const storeId = sellerId(req);
  const ownProductFilter = { createdBySellerId: storeId };
  const categoryIds = await Product.distinct("categoryId", {
    $or: [{ status: "active" }, ownProductFilter],
  });
  const identifierPaths = new Set<string>();
  await Promise.all(categoryIds.filter((categoryId) => mongoose.Types.ObjectId.isValid(String(categoryId))).map(async (categoryId) => {
    const fields = await getCategoryFields(String(categoryId)).catch(() => []);
    for (const field of fields) {
      if (!isCatalogIdentifierField(field)) continue;
      const key = String(field.formCode ?? "");
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) continue;
      identifierPaths.add(key);
      identifierPaths.add(`variants.${key}`);
      identifierPaths.add(`attributes.${key}`);
      identifierPaths.add(`variants.attributes.${key}`);
    }
  }));
  const identifierSearch = Array.from(identifierPaths, (path) => ({ [path]: matcher }));
  const productMatches = await Product.find({
    $and: [
      { $or: [{ status: "active" }, ownProductFilter] },
      { $or: [
        { name: matcher },
        { name_autocomplete: matcher },
        { sku: matcher },
        { normalizedBarcode: matcher },
        { "productCode.value": matcher },
        { "variants.normalizedBarcode": matcher },
        { "variants.productCode.value": matcher },
        { "variants.sku": matcher },
        { mpn: matcher },
        { model: matcher },
        { modelNumber: matcher },
        { manufacturerPartNumber: matcher },
        { "variants.mpn": matcher },
        { "variants.model": matcher },
        { "variants.modelNumber": matcher },
        { "variants.manufacturerPartNumber": matcher },
        ...identifierSearch,
      ] },
    ],
  })
    .select("+createdBySellerId")
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .sort({ createdAt: -1 })
    .limit(30)
    .lean();

  const productIds = productMatches.map((product: any) => product._id);
  const [listings, editRequests] = await Promise.all([
    SellerListing.find({ sellerId: storeId, productId: { $in: productIds } }).lean(),
    ProductEditRequest.find({
      sellerId: storeId,
      productId: { $in: productIds },
      status: { $in: ["pending_review", "changes_requested"] },
    }).sort({ updatedAt: -1 }).lean(),
  ]);
  const listingByProduct = new Map(listings.map((listing: any) => [String(listing.productId), listing]));
  const editRequestByProduct = new Map(editRequests.map((request: any) => [String(request.productId), request]));
  res.json({ data: productMatches.map((product: any) => {
    const listing = listingByProduct.get(String(product._id)) ?? null;
    const editRequest = editRequestByProduct.get(String(product._id)) ?? null;
    return {
      product,
      listing,
      editRequest,
      alreadyListed: Boolean(listing),
      canList: product.status === "active" || String(product.createdBySellerId ?? "") === String(storeId),
      createdByCurrentStore: String(product.createdBySellerId ?? "") === String(storeId),
      canEditProduct:
        String(product.createdBySellerId ?? "") === String(storeId) &&
        String(product.reviewStatus ?? "") === "changes_requested",
      reviewStatus: product.reviewStatus ?? "approved",
      reviewNote: product.reviewNote ?? null,
    };
  }) });
}

/**
 * Lightweight picker used by seller related-product pickers. Mirrors
 * /api/products/picker but also includes products introduced by this store.
 */
export async function listSellerPickerProducts(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const storeId = sellerId(req);
  const rawLimit = Number(req.query.limit);
  const limit =
    req.query.limit === undefined || req.query.limit === "" || !Number.isFinite(rawLimit)
      ? 100
      : Math.min(500, Math.max(1, Math.trunc(rawLimit)));
  const rawSkip = Number(req.query.skip);
  const skip =
    req.query.skip === undefined || req.query.skip === "" || !Number.isFinite(rawSkip)
      ? 0
      : Math.max(0, Math.trunc(rawSkip));

  const query: Record<string, any> = {
    $or: [{ status: "active" }, { createdBySellerId: storeId }],
  };
  const search = String(req.query.search ?? "").trim();
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query.name = { $regex: escaped, $options: "i" };
  }

  const [rows, total] = await Promise.all([
    Product.find(query)
      .select("_id name price sku images")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Product.countDocuments(query),
  ]);

  res.json({
    data: {
      data: rows.map((product: any) => {
        const images = Array.isArray(product.images) ? product.images : [];
        return {
          _id: String(product._id),
          name: product.name ?? "",
          price: product.price ?? 0,
          sku: product.sku ?? "",
          images,
          image: images[0] ?? "",
        };
      }),
      total,
      limit,
      skip,
    },
  });
}

/** Load a shared product and this store's open catalog correction request. */
export async function getSellerProductEditRequest(req: Request, res: Response): Promise<void> {
  await connection();
  const productId = param(req, "productId");
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid catalog product ID."] });
  }
  const storeId = sellerId(req);
  const product: any = await Product.findOne({ _id: productId, status: "active" })
    .select("+createdBySellerId")
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .populate("relatedProducts.product", "name")
    .lean();
  if (!product) throw new AppError("This catalog product is not available for edit requests.", 404);
  if (String(product.createdBySellerId ?? "") === String(storeId)) {
    throw new AppError("Use the product edit response flow for products created by your store.", 409);
  }

  const request = await ProductEditRequest.findOne({
    sellerId: storeId,
    productId,
    status: { $in: ["pending_review", "changes_requested"] },
  })
    .sort({ updatedAt: -1 })
    .lean();
  res.json({ data: { product, request } });
}

/** Submit category-defined shared-field changes for admin review. */
export async function submitSellerProductEditRequest(req: Request, res: Response): Promise<void> {
  await connection();
  const productId = param(req, "productId");
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid catalog product ID."] });
  }
  const storeId = sellerId(req);
  const product: any = await Product.findOne({ _id: productId, status: "active" })
    .select("+createdBySellerId")
    .lean();
  if (!product) throw new AppError("This catalog product is not available for edit requests.", 404);
  if (String(product.createdBySellerId ?? "") === String(storeId)) {
    throw new AppError("Use the product edit response flow for products created by your store.", 409);
  }

  const sets = await getCategoryAttributeSets(String(product.categoryId));
  const allowed = new Set([
    "name", "description", "shortDescription", "images", "tags", "hasVariants",
    "variantThemes", "variantValues", "variants", "productCode", "type", "value",
    "relatedProducts",
  ]);
  const variantAllowed = new Set(["variantId", "_id", "productCode", "normalizedBarcode", "mainImage", "images"]);
  const addFieldKeys = (groups: any[]) => {
    for (const group of groups ?? []) {
      const groupCode = formKey(String(group.code ?? "")).toLowerCase();
      if (["offers", "offerids", "logistics", "logisticsandshipping", "shipping"].includes(groupCode)) continue;
      for (const field of group.attributes ?? []) {
        if (field.isOffer === true) continue;
        const code = String(field.code ?? "");
        if (!code) continue;
        // Product-level carrier is store shipping configuration, not a shared
        // product field sellers may edit through product edit requests.
        if (String(code).replace(/[^a-z0-9]/gi, "").toLowerCase() === "carrier") continue;
        const key = formKey(code);
        if (["promotions", "offerIds", "promotionIds", "carrier", "price", "listPrice", "quantity", "lowStockThreshold"].includes(key)) continue;
        allowed.add(code);
        allowed.add(key);
        if (field.isVariant === true || field.isVariantAttribute === true || groupCode === "productcode") {
          variantAllowed.add(code);
          variantAllowed.add(key);
        }
      }
      addFieldKeys(group.children ?? []);
    }
  };
  for (const set of sets) addFieldKeys(set.groups);

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const candidate = body.changes && typeof body.changes === "object" ? body.changes : body;
  const changes: Record<string, any> = {};
  const stableValue = (value: any): any => {
    if (value instanceof mongoose.Types.ObjectId) return value.toString();
    if (Array.isArray(value)) return value.map(stableValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
      );
    }
    return value;
  };
  for (const [key, value] of Object.entries(candidate)) {
    if (!allowed.has(key) || value === undefined) continue;
    let currentValue = product[key];
    if ((key === "type" || key === "value") && !product.hasVariants && product.productCode) {
      currentValue = product.productCode[key];
    }
    if (JSON.stringify(stableValue(currentValue)) === JSON.stringify(stableValue(value))) continue;
    if (key === "variants" && Array.isArray(value)) {
      changes.variants = value.map((variant: any) => {
        if (!variant || typeof variant !== "object") return variant;
        const safeVariant: Record<string, any> = {};
        for (const [variantKey, variantValue] of Object.entries(variant)) {
          if (variantAllowed.has(variantKey)) safeVariant[variantKey] = variantValue;
        }
        if (variant.attributes && typeof variant.attributes === "object") {
          safeVariant.attributes = Object.fromEntries(
            Object.entries(variant.attributes).filter(([variantKey]) => variantAllowed.has(variantKey)),
          );
        }
        return safeVariant;
      });
    } else {
      changes[key] = value;
    }
  }
  if (Object.keys(changes).length === 0) {
    throw new ValidationError({ changes: ["No editable shared product fields were submitted."] });
  }

  const existing = await ProductEditRequest.findOne({
    sellerId: storeId,
    productId,
    status: { $in: ["pending_review", "changes_requested"] },
  }).sort({ updatedAt: -1 });
  if (existing?.status === "pending_review") {
    throw new AppError("Your edit request is already waiting for admin review.", 409);
  }
  if (existing) {
    existing.changes = changes;
    existing.status = "pending_review";
    existing.reviewNote = null;
    existing.reviewedBy = null;
    existing.reviewedAt = null;
    await existing.save();
    res.json({ data: existing.toJSON() });
    return;
  }

  const created = await ProductEditRequest.create({
    sellerId: storeId,
    productId: new mongoose.Types.ObjectId(productId),
    changes,
    status: "pending_review",
  });
  res.status(201).json({ data: created.toJSON() });
}

/** Load one shared product and this store's offer for the shared rich form. */
export async function getSellerCatalogProduct(req: Request, res: Response): Promise<void> {
  await connection();
  const productId = param(req, "productId");
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Invalid catalog product ID."] });
  }
  const storeId = sellerId(req);
  const product: any = await Product.findOne({
    _id: productId,
    $or: [{ status: "active" }, { createdBySellerId: storeId }],
  })
    .select("+createdBySellerId")
    .populate("brand", "name logoUrl url_slug")
    .populate("categoryId", "name slug")
    .populate({ path: "carrier", model: Carrier, select: "name" })
    .populate("relatedProducts.product", "name")
    .lean();
  if (!product) throw new AppError("This catalog product is not available to your store.", 404);
  const listing = await SellerListing.findOne({ sellerId: storeId, productId }).lean();
  res.json({ data: {
    product,
    listing,
    alreadyListed: Boolean(listing),
    canList: product.status === "active" || String(product.createdBySellerId ?? "") === String(storeId),
    createdByCurrentStore: String(product.createdBySellerId ?? "") === String(storeId),
    canEditProduct: String(product.createdBySellerId ?? "") === String(storeId) && product.reviewStatus === "changes_requested",
    reviewStatus: product.reviewStatus ?? "approved",
    reviewNote: product.reviewNote ?? null,
  } });
}

export async function lookupCatalogBarcode(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const digits = clean(param(req, "barcode"), 40).replace(/\D/g, "");
  const inferred = digits.length === 12 ? "UPC" : digits.length === 13 ? "EAN" : "EAN";
  const code = normalizeBarcode(req.query.type ?? inferred, digits);
  const storeId = sellerId(req);
  const product: any = await findProductByBarcode(
    code.normalized,
    code.value,
    false,
    String(storeId),
  );
  if (!product) {
    res.json({ data: { found: false, normalizedBarcode: code.normalized } });
    return;
  }
  const [listing, editRequest] = await Promise.all([
    SellerListing.findOne({ sellerId: storeId, productId: product._id }).lean(),
    ProductEditRequest.findOne({
      sellerId: storeId,
      productId: product._id,
      status: { $in: ["pending_review", "changes_requested"] },
    }).sort({ updatedAt: -1 }).lean(),
  ]);
  res.json({
    data: {
      found: true,
      product,
      matchedVariantId: product.matchedVariant?.variantId ?? null,
      alreadyListed: Boolean(listing),
      listing,
      canList: product.status === "active" || String(product.createdBySellerId ?? "") === String(storeId),
      createdByCurrentStore: String(product.createdBySellerId ?? "") === String(storeId),
      canEditProduct:
        String(product.createdBySellerId ?? "") === String(storeId) &&
        String(product.reviewStatus ?? "") === "changes_requested",
      reviewStatus: product.reviewStatus ?? "approved",
      reviewNote: product.reviewNote ?? null,
      editRequest,
    },
  });
}

export async function getSellerCatalogSchema(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const categoryId = param(req, "categoryId");
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    throw new ValidationError({ categoryId: ["Invalid category ID."] });
  }
  const sets = await getCategoryAttributeSets(categoryId);
  res.json({ data: sets });
}

export async function createListing(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const productId = clean(req.body?.productId, 40);
  if (!mongoose.Types.ObjectId.isValid(productId)) {
    throw new ValidationError({ productId: ["Select a valid catalog product."] });
  }
  const listingSellerId = sellerId(req);
  // Owners may prepare their offer while their new product is still awaiting
  // admin approval; the product stays hidden from customers until approved.
  const product: any = await Product.findOne({
    _id: productId,
    $or: [{ status: "active" }, { createdBySellerId: listingSellerId }],
  })
    .select("hasVariants variants brand categoryId status +createdBySellerId")
    .lean();
  if (!product) throw new AppError("This catalog product is not available for listing.", 404);

  const brand = await Brand.findOne({ _id: product.brand, status: "active" }).select("_id").lean();
  if (!brand) throw new AppError("The product's brand is not currently approved.", 409);

  const existing: any = await SellerListing.findOne({ sellerId: listingSellerId, productId });
  const offerFields = await getOfferAttributes(String(product.categoryId));
  const listingAttributes = sanitizeOfferValues(req.body?.attributes, offerFields, false, product.hasVariants === true);
  await validateStoreCarrierValues(listingSellerId, offerFields, listingAttributes);

  const rawVariants = Array.isArray(req.body?.variants) ? req.body.variants : [];
  let variants: Array<Record<string, unknown>> = [];
  if (product.hasVariants) {
    if (rawVariants.length === 0) {
      throw new ValidationError({ variants: ["Select at least one variant for your store offer."] });
    }
    const availableIds = new Set(
      (product.variants ?? []).map((v: any) => String(v.variantId ?? v._id ?? v.sku ?? "")),
    );
    const seen = new Set<string>();
    const selectedOffers = new Map<string, Record<string, unknown>>();
    for (const v of rawVariants) {
      const variantId = clean(v?.variantId, 120);
      const price = Number(v?.price);
      const quantity = Number(v?.quantity);
      if (!variantId || !availableIds.has(variantId) || seen.has(variantId)) {
        throw new ValidationError({ variants: ["Each selected variant must be unique and belong to the catalog product."] });
      }
      if (!Number.isFinite(price) || price <= 0 || !Number.isInteger(quantity) || quantity < 0) {
        throw new ValidationError({ variants: ["Each variant needs a positive price and a non-negative whole-number stock quantity."] });
      }
      seen.add(variantId);
      const attributes = sanitizeOfferValues(v?.attributes, offerFields, true, true);
      await validateStoreCarrierValues(listingSellerId, offerFields, attributes);
      const previous = existing?.variants?.find((entry: any) => String(entry.variantId) === variantId);
      if (previous && quantity < Number(previous.reserved ?? 0)) {
        throw new ValidationError({ variants: ["Stock cannot be lower than units reserved for open orders."] });
      }
      selectedOffers.set(variantId, {
        ...(previous?.toObject?.() ?? previous ?? {}),
        variantId,
        sku: clean(v?.sku, 100) || null,
        price,
        quantity,
        reserved: Number(previous?.reserved ?? 0),
        attributes,
        isActive: previous?.isActive ?? true,
      });
    }

    const previousVariants = (existing?.variants ?? []) as any[];
    const previousIds = new Set(previousVariants.map((entry) => String(entry.variantId)));
    variants = previousVariants.map((previous: any) => {
      const variantId = String(previous.variantId);
      const selected = selectedOffers.get(variantId);
      if (selected) {
        selectedOffers.delete(variantId);
        return { ...selected, isActive: true };
      }
      if (previous.isActive !== false && Number(previous.reserved ?? 0) > 0) {
        throw new ValidationError({ variants: ["A variant with open orders cannot be removed from your offer."] });
      }
      return { ...(previous?.toObject?.() ?? previous), isActive: false };
    });
    for (const [variantId, offer] of selectedOffers) {
      if (!previousIds.has(variantId)) variants.push({ ...offer, isActive: true });
    }
  }

  const price = Number(req.body?.price);
  const quantity = Number(req.body?.quantity);
  if (!product.hasVariants && (!Number.isFinite(price) || price <= 0)) {
    throw new ValidationError({ price: ["Price must be greater than zero."] });
  }
  if (!product.hasVariants && (!Number.isInteger(quantity) || quantity < 0)) {
    throw new ValidationError({ quantity: ["Stock must be a non-negative whole number."] });
  }

  const baseValues = {
    sellerSku: clean(req.body?.sellerSku, 100) || null,
    price: product.hasVariants ? 0 : price,
    quantity: product.hasVariants ? 0 : quantity,
    attributes: listingAttributes,
    condition: ["new", "used", "refurbished"].includes(req.body?.condition)
      ? req.body.condition
      : existing?.condition ?? "new",
    variants,
  };
  if (existing) {
    if (!product.hasVariants && Number(quantity) < Number(existing.reserved ?? 0)) {
      throw new ValidationError({ quantity: ["Stock cannot be lower than units reserved for open orders."] });
    }
    Object.assign(existing, baseValues);
    await existing.save();
    res.json({ data: existing.toJSON() });
    return;
  }
  const listing = await SellerListing.create({
    sellerId: listingSellerId,
    productId,
    reserved: 0,
    ...baseValues,
    isActive: true,
  });
  res.status(201).json({ data: listing.toJSON() });
}

export async function updateMyListing(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const id = param(req, "listingId");
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ValidationError({ listingId: ["Invalid listing ID."] });
  const listing: any = await SellerListing.findOne({ _id: id, sellerId: sellerId(req) });
  if (!listing) throw new AppError("Listing not found.", 404);

  for (const key of ["price", "quantity"] as const) {
    if (req.body?.[key] === undefined) continue;
    const value = Number(req.body[key]);
    if (!Number.isFinite(value) || value < 0 || (key === "quantity" && !Number.isInteger(value)) || (key === "price" && value === 0 && !listing.variants.length)) {
      throw new ValidationError({ [key]: [`Invalid ${key}.`] });
    }
    if (key === "quantity" && value < Number(listing.reserved ?? 0)) {
      throw new ValidationError({ quantity: ["Stock cannot be lower than units reserved for open orders."] });
    }
    listing[key] = value;
  }
  if (req.body?.isActive !== undefined) listing.isActive = Boolean(req.body.isActive);
  if (req.body?.sellerSku !== undefined) listing.sellerSku = clean(req.body.sellerSku, 100) || null;
  if (Array.isArray(req.body?.variants)) {
    const nextById = new Map(req.body.variants.map((v: any) => [clean(v?.variantId, 120), v]));
    listing.variants = listing.variants.map((variant: any) => {
      const next: any = nextById.get(String(variant.variantId));
      if (!next) return variant;
      const price = Number(next.price);
      const quantity = Number(next.quantity);
      if (!Number.isFinite(price) || price <= 0 || !Number.isInteger(quantity) || quantity < Number(variant.reserved ?? 0)) {
        throw new ValidationError({ variants: ["Variant price must be positive and stock cannot be below reserved units."] });
      }
      if (next.isActive === false && Number(variant.reserved ?? 0) > 0) {
        throw new ValidationError({ variants: ["A variant with reserved orders cannot be disabled."] });
      }
      variant.price = price;
      variant.quantity = quantity;
      variant.isActive = next.isActive === undefined ? variant.isActive : Boolean(next.isActive);
      return variant;
    });
  }
  await listing.save();
  res.json({ data: listing.toJSON() });
}

/* ----------------------- seller brand/catalog requests ----------------------- */

export async function listMyBrandRequests(req: Request, res: Response): Promise<void> {
  await connection();
  const requests = await SellerBrandRequest.find({ sellerId: sellerId(req) }).sort({ createdAt: -1 }).lean();
  res.json({ data: requests });
}

export async function createBrandRequest(req: Request, res: Response): Promise<void> {
  await connection();
  const brandName = clean(req.body?.brandName, 120);
  if (!brandName) throw new ValidationError({ brandName: ["Brand name is required."] });
  const normalizedName = brandName.toLocaleLowerCase().replace(/\s+/g, " ");
  const existingBrand = await Brand.findOne({ name: new RegExp(`^${normalizedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }).select("_id name status").lean();
  if (existingBrand?.status === "active") {
    res.status(200).json({ data: { alreadyExists: true, brand: existingBrand } });
    return;
  }
  const pending = await SellerBrandRequest.findOne({ sellerId: sellerId(req), normalizedName, status: "pending" });
  if (pending) {
    res.status(200).json({ data: pending.toJSON() });
    return;
  }
  const request = await SellerBrandRequest.create({
    sellerId: sellerId(req),
    brandName,
    normalizedName,
    logoUrl: clean(req.body?.logoUrl, 500) || null,
    website: clean(req.body?.website, 300) || null,
    evidenceUrl: clean(req.body?.evidenceUrl, 500) || null,
    message: clean(req.body?.message, 1500) || null,
    brandId: existingBrand?._id ?? null,
    status: "pending",
  });
  res.status(201).json({ data: request.toJSON() });
}

export async function createCatalogProduct(req: Request, res: Response): Promise<void> {
  await connection();
  const name = clean(req.body?.name, 200);
  const categoryId = clean(req.body?.categoryId, 40);
  const brandId = clean(req.body?.brandId, 40);
  const hasVariants = req.body?.hasVariants === true;
  // Product details and store offers are separate forms. New clients create
  // the catalog product only (createOffer: false) and add the offer from the
  // dedicated "Your offer" form; legacy callers can still create both at once.
  const createOffer = req.body?.createOffer !== false;
  if (!name) throw new ValidationError({ name: ["Product name is required."] });
  if (!mongoose.Types.ObjectId.isValid(categoryId) || !(await Category.exists({ _id: categoryId }))) {
    throw new ValidationError({ categoryId: ["Select a valid category."] });
  }
  if (!mongoose.Types.ObjectId.isValid(brandId) || !(await Brand.exists({ _id: brandId, status: "active" }))) {
    throw new ValidationError({ brandId: ["Select an approved brand."] });
  }

  const categoryFields = await getCategoryFields(categoryId);
  const relatedProductsField = categoryFields.find(isRelatedProductsField);
  const relatedProducts = normalizeRelatedProducts(
    req.body?.relatedProducts ?? req.body?.productAttributes?.relatedProducts,
  );
  if (relatedProductsField?.isRequired === true && relatedProducts.length === 0) {
    throw new ValidationError({ relatedProducts: ["Select at least one related product."] });
  }
  const productCodeFields = categoryFields.filter((field) => String(field.groupCode).toLowerCase() === "productcode");
  const productCodeTypeField = productCodeFields.find((field) => field.formCode.toLowerCase() === "type");
  const productCodeValueField = productCodeFields.find((field) => field.formCode.toLowerCase() === "value");
  const isCarrierField = (field: any) => String(field?.code ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "carrier" || String(field?.formCode ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "carrier";
  const masterFields = categoryFields.filter((field) => field.isOffer !== true && String(field.groupCode).toLowerCase() !== "productcode" && (!hasVariants || (field.isVariant !== true && field.isVariantAttribute !== true)) && !["name", "categoryId", "brand", "productCode", "normalizedBarcode", "price", "quantity", "variants", "relatedProducts", "carrier"].includes(field.formCode) && !isRelatedProductsField(field) && !isCarrierField(field));
  const variantFields = hasVariants
    ? categoryFields.filter((field) => field.isOffer !== true && (field.isVariant === true || field.isVariantAttribute === true || String(field.groupCode).toLowerCase() === "productcode") && !["name", "categoryId", "brand", "productCode", "normalizedBarcode", "price", "quantity", "variants", "relatedProducts", "carrier"].includes(field.formCode) && !isRelatedProductsField(field) && !isCarrierField(field))
    : [];
  const productAttributes = sanitizeAttributeValues(req.body?.productAttributes, masterFields);
  const rootCodeAttributes = req.body?.productAttributes && typeof req.body.productAttributes === "object"
    ? req.body.productAttributes
    : {};
  if (!hasVariants && productCodeTypeField && productCodeValueField) {
    const hasType = Boolean(rootCodeAttributes[productCodeTypeField.formCode] ?? rootCodeAttributes[productCodeTypeField.code]);
    const hasValue = Boolean(rootCodeAttributes[productCodeValueField.formCode] ?? rootCodeAttributes[productCodeValueField.code]);
    if (hasType !== hasValue) throw new ValidationError({ productCode: ["Choose both product code type and value."] });
  }
  if (!hasVariants && productCodeTypeField && productCodeValueField) {
    delete productAttributes[productCodeTypeField.formCode];
    delete productAttributes[productCodeValueField.formCode];
  }
  const offerFields = categoryFields.filter((field) => field.isOffer === true);
  const offerAttributes = createOffer
    ? sanitizeOfferValues(req.body?.offerAttributes, offerFields, false, hasVariants)
    : {};
  const storeId = sellerId(req);
  if (createOffer) {
    await validateStoreCarrierValues(storeId, offerFields, offerAttributes);
  }

  let productCode: { type: BarcodeType; value: string } | null = null;
  let normalizedBarcode: string | null = null;
  const rawRootCode = req.body?.productCode ?? (
    req.body?.type && req.body?.value
      ? { type: req.body.type, value: req.body.value }
      : productCodeTypeField && productCodeValueField &&
          (rootCodeAttributes[productCodeTypeField.formCode] ?? rootCodeAttributes[productCodeTypeField.code]) &&
          (rootCodeAttributes[productCodeValueField.formCode] ?? rootCodeAttributes[productCodeValueField.code])
        ? {
            type: rootCodeAttributes[productCodeTypeField.formCode] ?? rootCodeAttributes[productCodeTypeField.code],
            value: rootCodeAttributes[productCodeValueField.formCode] ?? rootCodeAttributes[productCodeValueField.code],
          }
      : null
  );
  if (!hasVariants && rawRootCode?.value) {
    const code = normalizeBarcode(rawRootCode.type, rawRootCode.value);
    productCode = { type: code.type, value: code.value };
    normalizedBarcode = code.normalized;
  }
  if (!hasVariants && productCodeFields.some((field) => field.isRequired) && !rawRootCode?.value) {
    throw new ValidationError({ productCode: ["A product code is required for this category."] });
  }

  let requestVariants: Array<Record<string, any>> = [];
  let variantOffers: Array<Record<string, any>> = [];
  if (hasVariants) {
    const rawVariants = Array.isArray(req.body?.variants) ? req.body.variants : [];
    if (rawVariants.length === 0) {
      throw new ValidationError({ variants: ["Add at least one master variant."] });
    }
    const seenIds = new Set<string>();
    const seenCodes = new Set<string>();
    const offerById = new Map((Array.isArray(req.body?.variantOffers) ? req.body.variantOffers : [])
      .map((offer: any) => [String(offer.variantId ?? ""), offer]));
    for (const rawVariant of rawVariants) {
      const variantId = clean(rawVariant?.variantId, 120) || randomBytes(12).toString("hex");
      if (seenIds.has(variantId)) throw new ValidationError({ variants: ["Variant identifiers must be unique."] });
      seenIds.add(variantId);
      const attributes = sanitizeAttributeValues(rawVariant?.attributes ?? rawVariant, variantFields);
      const variantCodeAttributes = rawVariant?.attributes && typeof rawVariant.attributes === "object"
        ? rawVariant.attributes
        : rawVariant;
      if (productCodeTypeField && productCodeValueField) {
        const hasType = Boolean(variantCodeAttributes?.[productCodeTypeField.formCode] ?? variantCodeAttributes?.[productCodeTypeField.code]);
        const hasValue = Boolean(variantCodeAttributes?.[productCodeValueField.formCode] ?? variantCodeAttributes?.[productCodeValueField.code]);
        if (hasType !== hasValue) throw new ValidationError({ variants: ["Choose both product code type and value for each variant."] });
      }
      const rawCode = rawVariant?.productCode ?? (
        rawVariant?.type && rawVariant?.value
          ? { type: rawVariant.type, value: rawVariant.value }
          : productCodeTypeField && productCodeValueField && attributes[productCodeTypeField.formCode] && attributes[productCodeValueField.formCode]
            ? { type: attributes[productCodeTypeField.formCode], value: attributes[productCodeValueField.formCode] }
            : null
      );
      let variantCode: { type: BarcodeType; value: string } | null = null;
      let variantBarcode: string | null = null;
      if (rawCode?.value) {
        const normalized = normalizeBarcode(rawCode.type, rawCode.value);
        if (seenCodes.has(normalized.normalized)) throw new AppError("A product code can only identify one variant in this request.", 409);
        seenCodes.add(normalized.normalized);
        variantCode = { type: normalized.type, value: normalized.value };
        variantBarcode = normalized.normalized;
      }
      requestVariants.push({
        variantId,
        attributes,
        productCode: variantCode,
        normalizedBarcode: variantBarcode,
      });

      const offerInput: any = offerById.get(variantId);
      if (!createOffer || !offerInput) continue;
      const price = Number(offerInput?.price);
      const quantity = Number(offerInput?.quantity);
      if (!Number.isFinite(price) || price <= 0 || !Number.isInteger(quantity) || quantity < 0) {
        throw new ValidationError({ variants: ["Each variant offer needs a positive price and non-negative whole-number stock."] });
      }
      const offerAttributesForVariant = sanitizeOfferValues(
        offerById.has(variantId) ? offerInput?.attributes : offerInput?.offerAttributes,
        offerFields,
        true,
        true,
      );
      await validateStoreCarrierValues(storeId, offerFields, offerAttributesForVariant);
      variantOffers.push({
        variantId,
        price,
        quantity,
        sellerSku: clean(offerInput?.sellerSku ?? offerInput?.sku, 100) || null,
        attributes: offerAttributesForVariant,
      });
    }
    const unknownOfferVariant = [...offerById.keys()].find((variantId) => !seenIds.has(String(variantId)));
    if (createOffer && unknownOfferVariant) {
      throw new ValidationError({ variants: ["An offer refers to a variant that is not part of this product."] });
    }
    if (createOffer && variantOffers.length === 0) {
      throw new ValidationError({ variants: ["Select at least one variant for your store offer."] });
    }
  } else if (createOffer) {
    const price = Number(req.body?.price);
    const quantity = Number(req.body?.quantity);
    if (!Number.isFinite(price) || price <= 0) throw new ValidationError({ price: ["Price must be greater than zero."] });
    if (!Number.isInteger(quantity) || quantity < 0) throw new ValidationError({ quantity: ["Stock must be a non-negative whole number."] });
    variantOffers = [{
      price,
      quantity,
      sellerSku: clean(req.body?.sellerSku, 100) || null,
      attributes: offerAttributes,
    }];
  }

  const codes = [normalizedBarcode, ...requestVariants.map((variant) => variant.normalizedBarcode)].filter(Boolean) as string[];
  if (codes.length > 0) {
    const codeValues = [...new Set(codes.flatMap((code) =>
      code.length === 13 && code.startsWith("0") ? [code, code.slice(1)] : [code],
    ))];
    const existingProduct = await Product.findOne({
      $or: [
        { normalizedBarcode: { $in: codes } },
        { "productCode.value": { $in: codeValues } },
        { "variants.normalizedBarcode": { $in: codes } },
        { "variants.productCode.value": { $in: codeValues } },
      ],
    }).select("+createdBySellerId").populate("brand", "name logoUrl url_slug").populate("categoryId", "name slug").lean();
    if (existingProduct) {
      if (existingProduct.status !== "active") {
        throw new AppError("A product with this identifier is currently unavailable or awaiting catalog approval.", 409);
      }
      await respondWithCatalogMatch(
        req,
        res,
        existingProduct,
        "This product code already identifies a shared catalog product. Add your listing to the existing product.",
      );
      return;
    }
  }

  const identifierMatches = await findCatalogProductsByIdentifiers(
    categoryId,
    brandId,
    categoryFields,
    productAttributes,
    requestVariants,
  );
  if (identifierMatches.length > 0) {
    if (identifierMatches.some((product: any) => product.status !== "active")) {
      throw new AppError("A product with this identifier is currently unavailable or awaiting catalog approval.", 409);
    }
    if (identifierMatches.length > 1) {
      res.status(409).json({
        error: "These MPN/model values match multiple catalog products. Contact support to resolve the match before requesting a duplicate.",
        data: { matches: identifierMatches },
      });
      return;
    }
    await respondWithCatalogMatch(
      req,
      res,
      identifierMatches[0],
      "An MPN/model value matches a shared catalog product. Add your offer to the existing product below.",
    );
    return;
  }

  const matchedByName = await Product.findOne({
    brand: new mongoose.Types.ObjectId(brandId),
    categoryId: new mongoose.Types.ObjectId(categoryId),
    name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
    status: { $ne: "inactive" },
  }).select("_id name brand categoryId").lean();
  if (matchedByName) {
    if (matchedByName.status !== "active") {
      throw new AppError("A product with this name and brand is currently unavailable or awaiting catalog approval.", 409);
    }
    await respondWithCatalogMatch(
      req,
      res,
      matchedByName,
      "A product with this name and brand is already in the catalog. Add your offer to the existing product below if it is the same item.",
    );
    return;
  }

  const [brand, category] = await Promise.all([
    Brand.findOne({ _id: brandId, status: "active" }).select("name").lean(),
    Category.findById(categoryId).select("name").lean(),
  ]);
  if (!brand || !category) throw new AppError("The selected brand or category is no longer available.", 409);
  const sellerSku = createOffer && !hasVariants ? clean(req.body?.sellerSku, 100) || null : null;
  if (createOffer && sellerSku && await SellerListing.exists({ sellerId: sellerId(req), sellerSku })) {
    throw new ValidationError({ sellerSku: ["You already use this seller SKU on another listing."] });
  }

  const themeFields = hasVariants
    ? categoryFields.filter((field) =>
        field.isOffer !== true && field.isVariant === true && String(field.groupCode).toLowerCase() !== "productcode" && !isRelatedProductsField(field) && String(field.code ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() !== "carrier",
      )
    : [];
  const variantThemes = [...new Set(themeFields.map((field) => field.formCode))];
  const variantValues: Record<string, string[]> = {};
  for (const theme of variantThemes) {
    variantValues[theme] = [...new Set(requestVariants
      .map((variant) => variant.attributes?.[theme])
      .filter((value) => value !== undefined && value !== null && value !== "")
      .map((value) => String(value)))];
  }
  const productVariants = hasVariants
    ? requestVariants.map((variant) => {
        const attributes = { ...(variant.attributes ?? {}) };
        return {
          ...attributes,
          variantId: variant.variantId,
          productCode: variant.productCode,
          normalizedBarcode: variant.normalizedBarcode,
          quantity: 0,
          reserved: 0,
          lowStockThreshold: 0,
        };
      })
    : [];
  const images = Array.isArray(req.body?.images)
    ? req.body.images.map((value: unknown) => clean(value, 1000)).filter(Boolean).slice(0, 12)
    : [];
  let product: any;
  try {
    product = await Product.create({
      productCode: hasVariants ? null : productCode,
      normalizedBarcode: hasVariants ? null : normalizedBarcode,
      name,
      name_autocomplete: name,
      sku: "",
      slug: `${slug(name)}-${normalizedBarcode || randomBytes(3).toString("hex")}`,
      categoryId,
      brand: brandId,
      createdBySellerId: sellerId(req),
      categoryName: category.name,
      brandName: brand.name,
      ...productAttributes,
      relatedProducts,
      hasVariants,
      variantThemes,
      variantValues,
      variants: productVariants,
      price: 0,
      listPrice: 0,
      quantity: 0,
      images,
      description: clean(req.body?.description, 10000),
      shortDescription: clean(req.body?.shortDescription, 1000),
      status: "draft",
      reviewStatus: "pending_review",
      reviewNote: null,
      reviewedBy: null,
      reviewedAt: null,
    });
  } catch (error: any) {
    if (error?.code === 11000 && codes.length > 0) {
      for (const code of codes) {
        const existing = await findProductByBarcode(code, code, true);
        if (existing) {
          if (existing.status !== "active") {
            throw new AppError("A product with this code is currently awaiting catalog approval.", 409);
          }
          await respondWithCatalogMatch(req, res, existing, "A matching product was added to the catalog at the same time. Add your offer to it below.");
          return;
        }
      }
    }
    throw error;
  }

  if (!createOffer) {
    res.status(201).json({
      data: {
        product,
        listing: null,
        alreadyListed: false,
        canList: true,
        reviewStatus: "pending_review",
      },
    });
    return;
  }

  try {
    const listing = await SellerListing.create({
      sellerId: sellerId(req),
      productId: product._id,
      sellerSku,
      price: hasVariants ? 0 : Number(req.body?.price),
      quantity: hasVariants ? 0 : Number(req.body?.quantity),
      reserved: 0,
      condition: "new",
      attributes: offerAttributes,
      variants: hasVariants
        ? variantOffers.map((offer) => ({
            variantId: offer.variantId,
            sku: offer.sellerSku ?? null,
            price: offer.price,
            quantity: offer.quantity,
            reserved: 0,
            attributes: offer.attributes ?? {},
            isActive: true,
          }))
        : [],
      isActive: true,
    });
    res.status(201).json({ data: { product, listing, alreadyListed: true, canList: false, reviewStatus: "pending_review" } });
  } catch (error) {
    await Product.deleteOne({ _id: product._id });
    throw error;
  }
}

/* ----------------------- admin review queues ----------------------- */

export async function listBrandRequests(req: Request, res: Response): Promise<void> {
  await connection();
  const rawStatus = clean(req.query.status, 30);
  const allowedStatuses = ["pending", "approved", "rejected"] as const;
  if (rawStatus && !allowedStatuses.includes(rawStatus as typeof allowedStatuses[number])) {
    throw new ValidationError({ status: ["Choose pending, approved, or rejected."] });
  }
  const status = rawStatus as typeof allowedStatuses[number] | "";
  const requests = await SellerBrandRequest.find(status ? { status } : {}).populate("sellerId", "businessName").populate("brandId", "name").sort({ createdAt: -1 }).lean();
  res.json({ data: requests });
}

export async function reviewBrandRequest(req: Request, res: Response): Promise<void> {
  await connection();
  const id = param(req, "requestId");
  const status = clean(req.body?.status, 30);
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ValidationError({ requestId: ["Invalid request ID."] });
  if (!["approved", "rejected"].includes(status)) throw new ValidationError({ status: ["Choose approved or rejected."] });
  const request = await SellerBrandRequest.findById(id);
  if (!request) throw new AppError("Brand request not found.", 404);
  let brandId: mongoose.Types.ObjectId | null = null;
  if (status === "approved") {
    let brand = await Brand.findOne({ name: new RegExp(`^${request.normalizedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") });
    if (!brand) {
      brand = await Brand.create({
        name: request.brandName,
        url_slug: slug(request.brandName),
        logoUrl: request.logoUrl,
        status: "active",
      });
    } else if (brand.status !== "active") {
      brand.status = "active";
      await brand.save();
    }
    brandId = brand._id;
  }
  request.status = status as "approved" | "rejected";
  request.brandId = brandId;
  request.reviewNote = clean(req.body?.note, 1000) || null;
  request.reviewedBy = new mongoose.Types.ObjectId(req.user!.id);
  request.reviewedAt = new Date();
  await request.save();
  res.json({ data: request.toJSON() });
}

/* ----------------------- admin seller management ---------------------- */

export async function createAdminSellerStore(req: Request, res: Response): Promise<void> {
  await connection();
  const businessName = clean(req.body?.businessName, 120);
  if (businessName.length < 2) {
    throw new ValidationError({ businessName: ["Store name must be at least 2 characters."] });
  }
  const owner: any = await User.findById(req.user!.id).select("_id name email role");
  if (!owner || owner.role !== "admin") throw new ForbiddenError("An admin account is required to create an admin-owned store.");

  const store = await Store.create({
    ownerUserId: owner._id,
    businessName,
    legalName: "",
    slug: `${slug(businessName)}-${randomBytes(3).toString("hex")}`,
    email: owner.email,
    phone: "",
    pickupAddress: { street: "", city: "", region: "", country: "CM" },
    deliveryFee: 0,
    freeDeliveryThreshold: null,
    deliveryRegions: [],
    estimatedDeliveryDays: 3,
    deliveryInstructions: null,
    status: "draft",
    setupCompletedAt: null,
    statusHistory: [],
    ownerHistory: [],
    submittedAt: new Date(),
  });
  const result = await Store.findById(store._id)
    .populate("ownerUserId", "name email")
    .lean();
  res.status(201).json({ data: result });
}

export async function updateAdminSellerStore(req: Request, res: Response): Promise<void> {
  await connection();
  const id = param(req, "sellerId");
  if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError("Store not found.", 404);
  const seller: any = await Store.findById(id);
  if (!seller) throw new AppError("Store not found.", 404);
  const body = req.body ?? {};

  if (body.businessName !== undefined) {
    const businessName = clean(body.businessName, 120);
    if (businessName.length < 2) throw new ValidationError({ businessName: ["Store name must be at least 2 characters."] });
    seller.businessName = businessName;
    seller.slug = `${slug(businessName)}-${String(seller._id).slice(-6)}`;
  }
  if (body.legalName !== undefined) {
    const legalName = clean(body.legalName, 160);
    if (!legalName) throw new ValidationError({ legalName: ["Legal business name is required."] });
    seller.legalName = legalName;
  }
  if (body.email !== undefined) {
    const email = clean(body.email, 200).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError({ email: ["Enter a valid contact email."] });
    seller.email = email;
  }
  if (body.phone !== undefined) {
    const phone = clean(body.phone, 40);
    if (!phone) throw new ValidationError({ phone: ["Phone number is required."] });
    seller.phone = phone;
  }
  if (body.website !== undefined) seller.website = clean(body.website, 300) || null;
  if (body.registrationNumber !== undefined) seller.registrationNumber = clean(body.registrationNumber, 100) || null;
  if (body.pickupAddress !== undefined) {
    const address = {
      street: clean(body.pickupAddress?.street, 240),
      city: clean(body.pickupAddress?.city, 100),
      region: clean(body.pickupAddress?.region, 100),
      country: clean(body.pickupAddress?.country, 2).toUpperCase(),
    };
    if (!address.street || !address.city || !address.region || address.country.length !== 2) {
      throw new ValidationError({ pickupAddress: ["Complete the pickup address and two-letter country code."] });
    }
    seller.pickupAddress = address;
  }
  if (body.deliveryRegions !== undefined) {
    const regions = Array.isArray(body.deliveryRegions)
      ? Array.from(new Set<string>(body.deliveryRegions.map((value: unknown) => clean(value, 100)).filter(Boolean)))
      : [];
    if (regions.length === 0) throw new ValidationError({ deliveryRegions: ["Add at least one delivery region."] });
    seller.deliveryRegions = regions;
  }
  if (body.deliveryFee !== undefined) {
    const value = Number(body.deliveryFee);
    if (!Number.isFinite(value) || value < 0) throw new ValidationError({ deliveryFee: ["Delivery fee must be zero or greater."] });
    seller.deliveryFee = value;
  }
  if (body.freeDeliveryThreshold !== undefined) {
    const value = body.freeDeliveryThreshold === "" || body.freeDeliveryThreshold === null ? null : Number(body.freeDeliveryThreshold);
    if (value !== null && (!Number.isFinite(value) || value < 0)) throw new ValidationError({ freeDeliveryThreshold: ["Threshold must be zero or greater."] });
    seller.freeDeliveryThreshold = value;
  }
  if (body.estimatedDeliveryDays !== undefined) {
    const value = Number(body.estimatedDeliveryDays);
    if (!Number.isInteger(value) || value < 1 || value > 90) throw new ValidationError({ estimatedDeliveryDays: ["Estimated delivery days must be between 1 and 90."] });
    seller.estimatedDeliveryDays = value;
  }
  if (body.deliveryInstructions !== undefined) seller.deliveryInstructions = clean(body.deliveryInstructions, 1000) || null;

  await seller.save();
  const updated = await Store.findById(seller._id)
    .populate("ownerUserId", "name email")
    .lean();
  res.json({ data: updated });
}

export async function listAdminSellerStores(req: Request, res: Response): Promise<void> {
  await connection();
  const status = clean(req.query.status, 30).toLowerCase();
  const search = clean(req.query.search, 120);
  const filter: Record<string, any> = {};
  if (status === "active") filter.status = "approved";
  else if (["draft", "suspended", "pending", "rejected"].includes(status)) filter.status = status;
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(escaped, "i");
    const ownerMatches: any[] = await User.find({
      $or: [{ name: matcher }, { email: matcher }],
    })
      .select("_id")
      .limit(100)
      .lean();
    filter.$or = [
      { businessName: matcher },
      { legalName: matcher },
      { email: matcher },
      { phone: matcher },
      { slug: matcher },
      { ownerUserId: { $in: ownerMatches.map((owner) => owner._id) } },
    ];
  }

  const sellers: any[] = await Store.find(filter)
    .select("businessName legalName slug email phone status statusNote statusHistory pickupAddress deliveryRegions createdAt updatedAt ownerUserId")
    .populate("ownerUserId", "name email")
    .populate("statusHistory.changedBy", "name email")
    .sort({ updatedAt: -1 })
    .limit(250)
    .lean();
  const ids = sellers.map((seller) => seller._id);
  const [listingStats, orderStats] = ids.length
    ? await Promise.all([
        SellerListing.aggregate([
          { $match: { sellerId: { $in: ids } } },
          {
            $group: {
              _id: "$sellerId",
              listingCount: { $sum: 1 },
              activeListingCount: { $sum: { $cond: ["$isActive", 1, 0] } },
            },
          },
        ]),
        Order.aggregate([
          { $unwind: "$sellerFulfillments" },
          { $match: { "sellerFulfillments.sellerId": { $in: ids } } },
          {
            $group: {
              _id: "$sellerFulfillments.sellerId",
              orderCount: { $sum: 1 },
              openOrderCount: {
                $sum: {
                  $cond: [
                    { $in: ["$sellerFulfillments.status", ["delivered", "cancelled"]] },
                    0,
                    1,
                  ],
                },
              },
            },
          },
        ]),
      ])
    : [[], []];
  const indexById = (rows: any[]) => new Map(rows.map((row) => [String(row._id), row]));
  const listingsById = indexById(listingStats);
  const ordersById = indexById(orderStats);
  res.json({
    data: sellers.map((seller) => ({
      ...seller,
      listingStats: listingsById.get(String(seller._id)) ?? { listingCount: 0, activeListingCount: 0 },
      orderStats: ordersById.get(String(seller._id)) ?? { orderCount: 0, openOrderCount: 0 },
    })),
  });
}

export async function getAdminSellerStore(req: Request, res: Response): Promise<void> {
  await connection();
  await expireUnconfirmedSellerFulfillments();
  const id = param(req, "sellerId");
  if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError("Store not found.", 404);
  const seller: any = await Store.findById(id)
    .populate("ownerUserId", "name email")
    .populate("ownerHistory.fromUserId", "name email")
    .populate("ownerHistory.toUserId", "name email")
    .populate("ownerHistory.changedBy", "name email")
    .populate("statusHistory.changedBy", "name email")
    .lean();
  if (!seller) throw new AppError("Store not found.", 404);
  const [listings, orders, payoutBatches, carriers] = await Promise.all([
    SellerListing.find({ sellerId: seller._id })
      .populate("productId", "name slug images status hasVariants variants")
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean(),
    Order.find({ "sellerFulfillments.sellerId": seller._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
    SellerPayoutBatch.find({ sellerId: seller._id }).sort({ scheduledAt: -1 }).limit(100).lean(),
    Carrier.find({ storeId: seller._id }).sort({ name: 1 }).lean(),
  ]);
  const sellerOrders = orders.map((order: any) => {
    const fulfillment = (order.sellerFulfillments ?? []).find(
      (entry: any) => String(entry.sellerId) === String(seller._id),
    );
    if (!fulfillment) return null;
    return {
      orderNumber: order.orderNumber,
      createdAt: order.createdAt,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      customer: {
        firstName: order.firstName,
        lastName: order.lastName,
        phone: order.customerPhone ?? null,
        email: order.email,
      },
      monetbilPayoutReady: isMonetbilDisbursementConfigured(),
      fulfillment,
      items: (fulfillment.itemIndexes ?? []).map((index: number) => order.products?.[index]).filter(Boolean),
    };
  }).filter(Boolean);
  res.json({
    data: {
      seller,
      listings,
      orders: sellerOrders,
      payoutBatches,
      carriers: carriers.map((carrier: any) => ({
        _id: String(carrier._id),
        name: carrier.name,
        contact: carrier.contact,
        email: carrier.email,
        costWeight: carrier.costWeight ?? 0,
        regionsServed: carrier.regionsServed ?? [],
        freeDeliveryThreshold: carrier.freeDeliveryThreshold ?? null,
        deliveryInstructions: carrier.deliveryInstructions ?? null,
      })),
    },
  });
}

export async function transferAdminSellerStoreOwner(req: Request, res: Response): Promise<void> {
  await connection();
  const id = param(req, "sellerId");
  const email = clean(req.body?.email, 200).toLowerCase();
  if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError("Store not found.", 404);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError({ email: ["Enter the email address of an existing seller account."] });
  }
  const [store, nextOwner] = await Promise.all([
    Store.findById(id),
    User.findOne({ email }).select("_id name email role"),
  ]);
  if (!store) throw new AppError("Store not found.", 404);
  if (!nextOwner || !["seller", "admin"].includes(nextOwner.role)) {
    throw new ValidationError({ email: ["No seller or admin account was found for this email."] });
  }
  if (String(store.ownerUserId) === String(nextOwner._id)) {
    throw new AppError("This seller already owns the store.", 409);
  }
  store.ownerHistory = store.ownerHistory ?? [];
  store.ownerHistory.push({
    fromUserId: store.ownerUserId,
    toUserId: nextOwner._id,
    changedBy: new mongoose.Types.ObjectId(req.user!.id),
    at: new Date(),
  });
  store.ownerUserId = nextOwner._id;
  await store.save();
  const updated = await Store.findById(store._id)
    .populate("ownerUserId", "name email")
    .populate("ownerHistory.fromUserId", "name email")
    .populate("ownerHistory.toUserId", "name email")
    .populate("ownerHistory.changedBy", "name email")
    .lean();
  res.json({ data: updated });
}

export async function updateAdminSellerStatus(req: Request, res: Response): Promise<void> {
  await connection();
  const id = param(req, "sellerId");
  const status = clean(req.body?.status, 30);
  const note = clean(req.body?.note, 1000);
  if (!mongoose.Types.ObjectId.isValid(id)) throw new AppError("Store not found.", 404);
  if (status !== "approved" && status !== "suspended") {
    throw new ValidationError({ status: ["Choose active or suspended."] });
  }
  if (!note) throw new ValidationError({ note: ["A reason is required for this status change."] });
  const seller: any = await Store.findById(id);
  if (!seller) throw new AppError("Store not found.", 404);
  if (seller.status === status) {
    throw new AppError(`This store is already ${status === "approved" ? "active" : "suspended"}.`, 409);
  }
  seller.status = status;
  seller.statusNote = status === "suspended" ? note : null;
  seller.statusHistory = seller.statusHistory ?? [];
  seller.statusHistory.push({
    status,
    changedBy: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
    at: new Date(),
    note,
  });
  await seller.save();
  res.json({ data: seller.toJSON() });
}

export async function cancelAdminSellerFulfillment(req: Request, res: Response): Promise<void> {
  await connection();
  const sellerId = param(req, "sellerId");
  const orderNumber = param(req, "orderNumber");
  const note = clean(req.body?.note, 1000);
  if (!mongoose.Types.ObjectId.isValid(sellerId)) throw new AppError("Store not found.", 404);
  if (!note) throw new ValidationError({ note: ["A cancellation reason is required."] });
  const order: any = await Order.findOne({
    orderNumber,
    "sellerFulfillments.sellerId": new mongoose.Types.ObjectId(sellerId),
  });
  if (!order) throw new AppError("Seller order not found.", 404);
  if (order.orderStatus === "cancelled") {
    throw new AppError("This order has already been cancelled.", 409);
  }
  const group = (order.sellerFulfillments ?? []).find(
    (entry: any) => String(entry.sellerId) === sellerId,
  );
  if (!group) throw new AppError("Seller fulfillment not found.", 404);
  if (group.legacyReadOnly) throw new AppError("This order is visible for history only; its payment is managed by Novaorizon.", 409);
  if (String(group.payment?.method ?? order.paymentMethod).toLowerCase().replace(/[^a-z]/g, "") !== "cashondelivery") {
    throw new AppError("Online paid fulfillments must go through the refund workflow before cancellation.", 409);
  }
  if (!["awaiting_seller_confirmation", "accepted", "preparing", "ready_for_pickup", "delivery_failed"].includes(group.status)) {
    throw new AppError("Only fulfillments that have not left for delivery can be cancelled here.", 409);
  }
  const now = new Date();
  group.status = "cancelled";
  group.codStatus = "not_collected";
  if (group.payment) {
    group.payment.status = "cancelled";
    group.payment.payout.status = "not_applicable";
  }
  group.statusNote = note;
  for (const index of group.itemIndexes ?? []) {
    const item = order.products?.[index];
    if (!item) continue;
    if (item.listingId && !item.inventoryDeducted) await releaseOrderItem(item);
    item.sellerCancelled = true;
  }
  order.markModified("products");
  order.statusHistory = order.statusHistory ?? [];
  order.statusHistory.push({
    status: "seller_fulfillment_cancelled",
    at: now,
    by: new mongoose.Types.ObjectId(req.user!.id),
    note,
  });
  refreshSellerOrderTotals(order, now, note);
  await order.save();
  res.json({
    data: {
      orderNumber: order.orderNumber,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      fulfillment: group.toObject(),
    },
  });
}

/* ----------------------- seller COD fulfillment ----------------------- */

export async function listMySellerOrders(req: Request, res: Response): Promise<void> {
  await connection();
  await expireUnconfirmedSellerFulfillments();
  const sellerObjectId = sellerId(req);
  const orders: any[] = await Order.find({
    "sellerFulfillments.sellerId": sellerObjectId,
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  const data = orders.map((order) => {
    const fulfillment = (order.sellerFulfillments ?? []).find(
      (group: any) => String(group.sellerId) === String(sellerObjectId),
    );
    if (!fulfillment) return null;
    return {
      orderNumber: order.orderNumber,
      createdAt: order.createdAt,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      returnReason: order.returnReason ?? null,
      returnRequestedAt: order.returnRequestedAt ?? null,
      refundStatus: order.refundStatus,
      customer: {
        firstName: order.firstName,
        lastName: order.lastName,
        phone: order.customerPhone ?? order.shippingAddress?.phone ?? null,
        email: order.email,
      },
      deliveryAddress: order.shippingAddress,
      fulfillment: {
        id: String(fulfillment._id),
        sellerId: String(fulfillment.sellerId),
        status: fulfillment.status,
        legacyReadOnly: fulfillment.legacyReadOnly === true,
        codStatus: fulfillment.codStatus,
        codAmount: fulfillment.codAmount,
        payment: fulfillment.payment ? {
          method: fulfillment.payment.method,
          status: fulfillment.payment.status,
          amount: fulfillment.payment.amount,
          currency: fulfillment.payment.currency,
          provider: fulfillment.payment.provider ?? null,
          providerReference: fulfillment.payment.providerReference ?? null,
          payout: {
            status: fulfillment.payment.payout?.status ?? "not_configured",
            payoutId: fulfillment.payment.payout?.payoutId ? String(fulfillment.payment.payout.payoutId) : null,
            batchId: fulfillment.payment.payout?.batchId ? String(fulfillment.payment.payout.batchId) : null,
            eligibleAt: fulfillment.payment.payout?.eligibleAt ?? null,
          },
        } : null,
        deliveryFee: fulfillment.deliveryFee,
        carrierId: fulfillment.carrierId ? String(fulfillment.carrierId) : null,
        carrierName: fulfillment.carrierName ?? null,
        deliveryTime: fulfillment.deliveryTime ?? null,
        deliveryInstructions: fulfillment.deliveryInstructions ?? null,
        estimateDays: fulfillment.deliveryEstimateDays,
        confirmationDeadline: fulfillment.confirmationDeadline ?? null,
        region: fulfillment.deliveryRegion,
        statusNote: fulfillment.statusNote ?? null,
        returnStatus: fulfillment.returnStatus ?? "not_requested",
        returnStatusNote: fulfillment.returnStatusNote ?? null,
        returnItemsVerifiedAt: fulfillment.returnItemsVerifiedAt ?? null,
        codRefundedAt: fulfillment.codRefundedAt ?? null,
      },
      monetbilPayoutReady: isMonetbilDisbursementConfigured(),
      items: (fulfillment.itemIndexes ?? [])
        .map((index: number) => order.products?.[index])
        .filter(Boolean)
        .map((item: any) => ({
          productId: String(item.productId),
          name: item.name,
          quantity: item.quantity,
          price: item.price,
          variantLabel: item.variantLabel ?? null,
          sellerSku: item.sellerSku ?? null,
          legacyInventoryUntracked: item.legacyInventoryUntracked === true,
        })),
    };
  }).filter(Boolean);
  res.json({ data });
}

const SELLER_FULFILLMENT_STATUSES = new Set([
  "accepted",
  "preparing",
  "ready_for_pickup",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "cancelled",
]);

const FULFILLMENT_TRANSITIONS: Record<string, Set<string>> = {
  awaiting_seller_confirmation: new Set(["accepted", "cancelled"]),
  accepted: new Set(["preparing", "cancelled"]),
  preparing: new Set(["ready_for_pickup", "cancelled"]),
  ready_for_pickup: new Set(["out_for_delivery", "cancelled"]),
  out_for_delivery: new Set(["delivered", "delivery_failed"]),
  delivery_failed: new Set(["out_for_delivery", "cancelled"]),
  delivered: new Set(),
  cancelled: new Set(),
};

export async function updateMySellerOrder(req: Request, res: Response): Promise<void> {
  await connection();
  const orderNumber = param(req, "orderNumber");
  const nextStatus = clean(req.body?.status, 40);
  const codCollected = req.body?.codCollected === true;
  const codRefunded = req.body?.codRefunded === true;
  const returnItemsVerified = req.body?.returnItemsVerified === true;
  if (!codRefunded && !returnItemsVerified && !SELLER_FULFILLMENT_STATUSES.has(nextStatus)) {
    throw new ValidationError({ status: ["Choose a valid fulfillment status."] });
  }

  const order: any = await Order.findOne({
    orderNumber,
    "sellerFulfillments.sellerId": sellerId(req),
  });
  if (!order) throw new AppError("Order not found.", 404);
  if (order.orderStatus === "cancelled") throw new AppError("This order has been cancelled.", 409);
  const paymentWasPaid = String(order.paymentStatus) === "paid";
  const group: any = order.sellerFulfillments.find(
    (entry: any) => String(entry.sellerId) === req.seller!.id,
  );
  if (!group) throw new AppError("Seller fulfillment not found.", 404);
  if (group.legacyReadOnly) throw new AppError("This legacy order is read-only because Novaorizon manages its payment.", 409);
  const isCod = String(group.payment?.method ?? order.paymentMethod)
    .toLowerCase()
    .replace(/[^a-z]/g, "") === "cashondelivery";
  if (!isCod && group.payment?.status !== "paid") {
    throw new AppError("This online payment must clear before the store can process fulfillment.", 409);
  }

  if (returnItemsVerified) {
    const approvedReturn = group.returnStatus === "approved_for_return";
    const legacyApproval = group.returnStatus === "seller_refund_due" && !group.returnItemsVerifiedAt;
    if (!approvedReturn && !legacyApproval) {
      throw new AppError("There is no approved item return awaiting verification by this store.", 409);
    }
    const now = new Date();
    group.returnStatus = "seller_refund_due";
    group.returnItemsVerifiedAt = now;
    group.returnStatusNote = clean(req.body?.note, 1000) || "Store received and verified the returned items.";
    for (const index of group.itemIndexes ?? []) {
      const item: any = order.products?.[index];
      if (!item?.inventoryDeducted) continue;
      await restockOrderItem(item);
      item.inventoryDeducted = false;
    }
    order.markModified("products");
    const returnResolved = (order.sellerFulfillments ?? [])
      .filter((entry: any) => entry.status !== "cancelled")
      .every((entry: any) => ["seller_refund_due", "refunded"].includes(String(entry.returnStatus)));
    if (returnResolved) {
      order.orderStatus = "returned";
      order.returnStatus = "items_verified";
      order.returnedAt = now;
      order.refundStatus = "pending";
      order.refundAmount = Number(order.total) || 0;
    }
    order.statusHistory = order.statusHistory ?? [];
    order.statusHistory.push({
      status: "seller_return_items_verified",
      at: now,
      by: new mongoose.Types.ObjectId(req.user!.id),
      note: group.returnStatusNote,
    });
    await order.save();
    res.json({
      data: {
        orderNumber: order.orderNumber,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        refundStatus: order.refundStatus,
        fulfillment: group.toObject(),
      },
    });
    return;
  }

  if (codRefunded) {
    if (
      !isCod ||
      group.returnStatus !== "seller_refund_due" ||
      !group.returnItemsVerifiedAt
    ) {
      throw new AppError("Confirm the returned items were received and verified before recording the COD refund.", 409);
    }
    group.returnStatus = "refunded";
    if (group.payment) group.payment.status = "refunded";
    group.codRefundedAt = new Date();
    group.returnStatusNote = clean(req.body?.note, 1000) || "Store confirmed cash refund to customer.";
    const activeReturns = (order.sellerFulfillments ?? []).filter(
      (entry: any) => entry.status !== "cancelled",
    );
    const allRefunded = activeReturns.length > 0 && activeReturns.every(
      (entry: any) => entry.returnStatus === "refunded",
    );
    if (allRefunded) {
      order.returnStatus = "refunded";
      order.paymentStatus = "refunded";
      order.refundStatus = "completed";
      order.refundedAt = new Date();
    }
    order.statusHistory = order.statusHistory ?? [];
    order.statusHistory.push({
      status: "seller_cod_refund_recorded",
      at: new Date(),
      by: new mongoose.Types.ObjectId(req.user!.id),
      note: group.returnStatusNote,
    });
    await order.save();
    res.json({
      data: {
        orderNumber: order.orderNumber,
        paymentStatus: order.paymentStatus,
        refundStatus: order.refundStatus,
        fulfillment: group.toObject(),
      },
    });
    return;
  }

  const allowed = FULFILLMENT_TRANSITIONS[group.status] ?? new Set<string>();
  if (!allowed.has(nextStatus)) {
    throw new AppError(`Cannot move fulfillment from ${group.status} to ${nextStatus}.`, 409);
  }
  if (codCollected && (!isCod || nextStatus !== "delivered")) {
    throw new ValidationError({ codCollected: ["Mark COD collected only after delivery."] });
  }
  if (nextStatus === "delivered" && isCod && !codCollected) {
    throw new ValidationError({ codCollected: ["Confirm cash collection before marking delivery complete."] });
  }
  if (codCollected && group.codStatus === "collected") {
    throw new AppError("COD has already been recorded as collected.", 409);
  }

  group.status = nextStatus;
  group.statusNote = clean(req.body?.note, 1000) || null;
  if (nextStatus === "delivered") group.deliveredAt = new Date();
  if (codCollected) {
    group.codStatus = "collected";
    group.codCollectedAt = new Date();
    if (group.payment) {
      group.payment.status = "paid";
      group.payment.paidAt = group.codCollectedAt;
      group.payment.payout.status = "not_applicable";
    }
    for (const index of group.itemIndexes ?? []) {
      const item: any = order.products[index];
      if (!item?.listingId || item.inventoryDeducted) continue;
      const outcome = await deductOrderItem(item);
      if (outcome === "ok") item.inventoryDeducted = true;
      if (outcome === "shortage") order.inventoryStatus = "shortage";
    }
  } else if (nextStatus === "delivery_failed") {
    group.codStatus = "not_collected";
  } else if (nextStatus === "cancelled") {
    if (!isCod) {
      throw new AppError("Online paid orders cannot be cancelled by a store. Ask an admin to process the refund first.", 409);
    }
    group.codStatus = "not_collected";
    if (group.payment) {
      group.payment.status = "cancelled";
      group.payment.payout.status = "not_applicable";
    }
    for (const index of group.itemIndexes ?? []) {
      const item: any = order.products[index];
      if (item?.listingId && !item.inventoryDeducted) await releaseOrderItem(item);
      if (item) item.sellerCancelled = true;
    }
  }

  const groups: any[] = order.sellerFulfillments ?? [];
  const activeGroups = groups.filter((entry) => entry.status !== "cancelled");
  const due = activeGroups.filter((entry) => entry.payment?.status !== "paid");
  const collected = activeGroups.filter((entry) => entry.payment?.status === "paid");
  if (activeGroups.length === 0) {
    order.paymentStatus = "cancelled";
    order.subtotal = 0;
    order.shippingCost = 0;
    order.discount = 0;
    order.total = 0;
    order.cancelledAt = new Date();
    order.cancellationReason = group.statusNote || "All seller deliveries were cancelled.";
    order.shippingStatus = "pending";
  } else if (due.length === 0 && collected.length > 0) {
    order.paymentStatus = "paid";
  } else if (collected.length > 0) {
    order.paymentStatus = "partially_paid";
  } else {
    order.paymentStatus = "cod_pending";
  }
  if (activeGroups.length > 0) {
    order.subtotal = activeGroups.reduce((sum, entry) => sum + (Number(entry.subtotal) || 0), 0);
    order.shippingCost = activeGroups.reduce((sum, entry) => sum + (Number(entry.deliveryFee) || 0), 0);
    order.total = activeGroups.reduce((sum, entry) => sum + (Number(entry.codAmount) || 0), 0);
    order.discount = Math.max(0, order.subtotal + order.shippingCost - order.total);
  }

  const marketplaceLines = (order.products ?? []).filter(
    (item: any) => item.listingId && !item.sellerCancelled,
  );
  if (marketplaceLines.length > 0 && marketplaceLines.every((item: any) => item.inventoryDeducted)) {
    order.inventoryDeducted = true;
    order.inventoryStatus = "deducted";
  } else if (marketplaceLines.some((item: any) => item.inventoryDeducted)) {
    order.inventoryDeducted = false;
    if (order.inventoryStatus !== "shortage") order.inventoryStatus = "processing";
  } else if (order.inventoryStatus !== "shortage") {
    order.inventoryDeducted = false;
    order.inventoryStatus = "pending";
  }
  order.markModified("products");

  const currentStatus = String(order.orderStatus);
  const derivedStatus = activeGroups.length === 0
    ? "cancelled"
    : activeGroups.every((entry) => entry.status === "delivered")
    ? "delivered"
    : activeGroups.some((entry) => ["out_for_delivery", "delivered"].includes(entry.status))
      ? "shipped"
      : activeGroups.some((entry) => ["preparing", "ready_for_pickup", "delivery_failed"].includes(entry.status))
        ? "processing"
        : activeGroups.some((entry) => entry.status === "accepted")
          ? "confirmed"
          : "pending";
  if (derivedStatus !== currentStatus) {
    const at = new Date();
    order.orderStatus = derivedStatus;
    if (derivedStatus === "confirmed") order.confirmedAt = at;
    if (derivedStatus === "processing") order.processingAt = at;
    if (derivedStatus === "shipped") {
      order.shippedAt = at;
      order.shippingStatus = "shipped";
    }
    if (["pending", "confirmed", "processing"].includes(derivedStatus)) {
      order.shippingStatus = "pending";
    }
    if (derivedStatus === "delivered") {
      order.deliveredAt = at;
      order.shippingStatus = "delivered";
      for (const entry of activeGroups) {
        if (entry.payment?.provider === "monetbil") {
          entry.payment.payout = entry.payment.payout ?? { status: "not_configured", payoutId: null };
          entry.payment.payout.eligibleAt = sellerPayoutEligibleAt(at);
        }
      }
    }
    if (derivedStatus === "cancelled") order.cancelledAt = at;
    order.statusHistory = order.statusHistory ?? [];
    order.statusHistory.push({
      status: derivedStatus,
      at,
      by: new mongoose.Types.ObjectId(req.user!.id),
      note: `Seller fulfillment updated to ${nextStatus.replaceAll("_", " ")}.`,
    });
  }
  await order.save();
  if (!paymentWasPaid && order.paymentStatus === "paid") {
    // COD cash collection is a real revenue event; mirror it into the ledger.
    await recordOrderIncome(order).catch((error) => {
      console.error("[updateMySellerOrder] income ledger failed:", error);
    });
  }
  res.json({
    data: {
      orderNumber: order.orderNumber,
      paymentStatus: order.paymentStatus,
      fulfillment: group.toObject(),
    },
  });
}
