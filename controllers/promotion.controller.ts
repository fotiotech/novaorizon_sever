import type { Request, Response } from "express";
import mongoose from "mongoose";
import Promotion, { type PromotionCalculationType } from "../models/Promotion.js";
import PromotionUsage from "../models/PromotionUsage.js";
import CustomerGroup from "../models/CustomerGroup.js";
import Product from "../models/Product.js";
import Category from "../models/Category.js";
import Brand from "../models/Brand.js";
import Collection from "../models/Collection.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { CALC_FIELDS, CALC_LABELS } from "../config/calc-fields.js";
import { invalidateRenderPromotionCache } from "../utils/render-promotions.js";
import { revalidateClientTags } from "../utils/revalidate-client.js";
import { syncPromotionProductRefs } from "../utils/promotion-sync.js";
import { getStoreProductIdSet } from "../utils/store-catalog-scope.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function isValidId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

function promotionOwnerScope(req: Request): Record<string, unknown> {
  return req.seller
    ? { storeId: new mongoose.Types.ObjectId(req.seller.id) }
    : { storeId: { $exists: false } };
}

async function validateSellerPromotionScope(req: Request, scope: any): Promise<void> {
  if (!req.seller) return;
  const productIds = [
    ...(Array.isArray(scope?.productIds) ? scope.productIds : []),
    ...(Array.isArray(scope?.excludeProductIds) ? scope.excludeProductIds : []),
  ].map((id) => String(id));
  if (productIds.some((id) => !isValidId(id))) {
    throw new ValidationError({ scope: ["Promotion product references are invalid."] });
  }
  const allowedProducts = await getStoreProductIdSet(req.seller.id);
  if (productIds.some((id) => !allowedProducts.has(id))) {
    throw new ValidationError({ scope: ["Promotions can only reference active products created by or listed in this store."] });
  }

  const rawCollectionIds: unknown[] = Array.isArray(scope?.collectionIds)
    ? scope.collectionIds
    : [];
  const collectionIds = rawCollectionIds.map((id) => String(id));
  if (collectionIds.some((id) => !isValidId(id))) {
    throw new ValidationError({ scope: ["Promotion collection references are invalid."] });
  }
  if (collectionIds.length) {
    const count = await Collection.countDocuments({
      _id: { $in: collectionIds },
      storeId: new mongoose.Types.ObjectId(req.seller.id),
      targetType: "Product",
    });
    if (count !== new Set(collectionIds).size) {
      throw new ValidationError({ scope: ["Promotions can only reference this store's product collections."] });
    }
  }

}

async function validateSellerExclusivePromotions(req: Request, raw: unknown): Promise<void> {
  if (!req.seller) return;
  const exclusiveWith = (Array.isArray(raw) ? raw : []).map(String);
  if (exclusiveWith.some((id) => !isValidId(id))) {
    throw new ValidationError({ exclusiveWith: ["Promotion references are invalid."] });
  }
  if (exclusiveWith.length) {
    const count = await Promotion.countDocuments({
      _id: { $in: exclusiveWith },
      ...promotionOwnerScope(req),
    });
    if (count !== new Set(exclusiveWith).size) {
      throw new ValidationError({ exclusiveWith: ["Choose promotions from this store only."] });
    }
  }
}

function buildPropertySnapshot(calculationType: string) {
  const defs = CALC_FIELDS[calculationType] ?? [];
  return defs.map((d, i) => ({
    code: d.code,
    name: d.name,
    type: d.type,
    isRequired: d.isRequired ?? false,
    isMultiple: d.type === "multi-select",
    options: d.options ?? [],
    defaultValue: d.defaultValue,
    validation: d.validation,
    sortOrder: i,
  }));
}

const RULE_OPERATORS = new Set([
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$in",
  "$nin",
  "$contains",
  "$exists",
]);

function normalizeRules(raw: any): { field: string; operator: string; value: any }[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((rule: any) => ({
      field: String(rule?.field ?? "").trim(),
      operator: String(rule?.operator ?? "$eq"),
      value: rule?.value ?? null,
    }))
    .filter(
      (rule) => !!rule.field && RULE_OPERATORS.has(rule.operator),
    );
}

function normalizeScope(scope: any) {
  const raw = String(scope?.appliesTo ?? "all");
  const appliesTo = raw === "all" ? "all" : "selected";
  return {
    appliesTo,
    match: (scope?.match === "any" ? "any" : "all") as "all" | "any",
    rules: appliesTo === "selected" ? normalizeRules(scope?.rules) : [],
    productIds: appliesTo === "selected" ? (scope?.productIds ?? []) : [],
    categoryIds: appliesTo === "selected" ? (scope?.categoryIds ?? []) : [],
    brandIds: appliesTo === "selected" ? (scope?.brandIds ?? []) : [],
    collectionIds: appliesTo === "selected" ? (scope?.collectionIds ?? []) : [],
    excludeProductIds: scope?.excludeProductIds ?? [],
  };
}

/* ------------------------- rule preview -------------------------------- */

export async function previewPromotionRules(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const body = req.body ?? {};
  const rules = normalizeRules(body.rules);
  const match = body.match === "any" ? "any" : "all";

  const promotionInput = body.promotion ?? body;
  const calculationType = String(
    promotionInput.promotionType?.calculationType ?? promotionInput.calculationType ?? "percentage",
  );
  const promotion = {
    name: String(promotionInput.name ?? ""),
    promotionType: { calculationType },
    propertyValues: promotionInput.propertyValues ?? {},
  };

  const limit = 2000;
  const storeProductIds = req.seller ? await getStoreProductIdSet(req.seller.id) : null;
  const products: any[] = await Product.find({
    status: "active",
    ...(storeProductIds ? { _id: { $in: [...storeProductIds] } } : {}),
  })
    // Rules may reference dynamic category attributes, so keep the document
    // intact (only drop the heavy embedding vectors).
    .select("-embedding -embeddingText -embeddingModel")
    .limit(limit)
    .lean();

  const { matchesPromotionRules } = await import("../utils/promotion-rules.js");
  const matched = products.filter((product) =>
    matchesPromotionRules(product, rules, match, { promotion }),
  );

  res.json({
    data: {
      count: matched.length,
      truncated: products.length >= limit,
      sample: matched.slice(0, 8).map((product) => ({
        _id: String(product._id),
        name: product.name,
        price: product.price,
        image: Array.isArray(product.images) ? product.images[0] : undefined,
      })),
    },
  });
}

/* -------------------------- composer options ---------------------------- */

export async function getPromotionOptions(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const ownerScope = promotionOwnerScope(req);
  const [
    customerGroups,
    promotions,
    products,
    categories,
    brands,
    collections,
  ] = await Promise.all([
      CustomerGroup.find().lean(),
      Promotion.find(ownerScope).select("name _id").sort({ createdAt: -1 }).lean(),
      Product.find(req.seller ? { _id: { $in: [] } } : {})
        .select("name _id sku price images")
        .sort({ createdAt: -1 })
        .lean(),
      Category.find().select("name _id slug").sort({ name: 1 }).lean(),
      Brand.find().select("name _id url_slug").sort({ name: 1 }).lean(),
      Collection.find({ ...ownerScope, targetType: "Product" }).select("name _id").sort({ name: 1 }).lean(),
    ]);

  res.json({
    data: {
      customerGroups: customerGroups.map((g: any) => ({
        label: g.name,
        value: g._id.toString(),
      })),
      promotions: promotions.map((p: any) => ({
        label: p.name,
        value: p._id.toString(),
      })),
      products: products.map((p: any) => ({
        value: p._id.toString(),
        label: p.name,
        sku: p.sku ?? undefined,
        price: typeof p.price === "number" ? p.price : undefined,
        // FIXED: original read p.image (singular), but Product has images[].
        image: Array.isArray(p.images) ? (p.images[0] ?? undefined) : undefined,
      })),
      categories: categories.map((c: any) => ({
        value: c._id.toString(),
        label: c.name,
        sublabel: c.slug ?? undefined,
      })),
      brands: brands.map((b: any) => ({
        value: b._id.toString(),
        label: b.name,
        sublabel: b.url_slug ?? undefined,
      })),
      collections: collections.map((c: any) => ({
        value: c._id.toString(),
        label: c.name,
      })),
      calculationTypes: Object.entries(CALC_FIELDS).map(([value, fields]) => ({
        value,
        label: CALC_LABELS[value] ?? value.replace(/_/g, " "),
        fields,
      })),
      sellerWorkspace: Boolean(req.seller),
    },
  });
}

/* -------------------------------- CRUD ---------------------------------- */

export async function createPromotion(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const data = req.body ?? {};
  const calculationType = String(data.calculationType ?? "");
  if (!Object.hasOwn(CALC_FIELDS, calculationType)) {
    throw new ValidationError({ calculationType: ["Choose a supported promotion type"] });
  }
  const validCalculationType = calculationType as PromotionCalculationType;
  if (!String(data.name ?? "").trim()) {
    throw new ValidationError({ name: ["Promotion name is required"] });
  }
  const startDate = new Date(data.startDate);
  const endDate = new Date(data.endDate);
  if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime()) || endDate <= startDate) {
    throw new ValidationError({ dates: ["The end date must be after the start date"] });
  }
  const propertyValues = Object.fromEntries(
    Object.entries(data.propertyValues ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ""),
  );
  const promotionType = {
    name: validCalculationType.replace(/_/g, " "),
    code: validCalculationType,
    description: null,
    calculationType: validCalculationType,
    properties: buildPropertySnapshot(validCalculationType),
    isActive: true,
  };

  const payload = {
    ...(req.seller ? { storeId: new mongoose.Types.ObjectId(req.seller.id) } : {}),
    createdBy: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : null,
    name: String(data.name).trim(),
    description: data.description ?? null,
    imageUrl: data.imageUrl || undefined,
    code: data.code?.trim().toUpperCase() || undefined,
    startDate,
    endDate,
    isActive: data.isActive ?? true,
    priority: data.priority ?? 0,
    promotionType,
    scope: normalizeScope(data.scope) as any,
    propertyValues: new Map(Object.entries(propertyValues)),
    customerEligibility: {
      allCustomers: data.customerEligibility?.allCustomers ?? true,
      customerGroupIds: data.customerEligibility?.customerGroupIds ?? [],
      minOrderAmount: data.customerEligibility?.minOrderAmount ?? 0,
    },
    usageLimits: {
      totalUses: data.usageLimits?.totalUses ?? null,
      perCustomer: data.usageLimits?.perCustomer ?? null,
      perOrder: data.usageLimits?.perOrder ?? 1,
    },
    stackable: data.stackable ?? false,
    exclusiveWith: data.exclusiveWith ?? [],
  };

  await validateSellerPromotionScope(req, payload.scope);
  await validateSellerExclusivePromotions(req, payload.exclusiveWith);

  try {
    const promotion = await Promotion.create(payload);
    await syncPromotionProductRefs(promotion._id, promotion.scope.productIds);
    invalidateRenderPromotionCache();
    void revalidateClientTags(["blocks", "promotions"]);
    res.status(201).json({ success: true, data: promotion.toObject() });
  } catch (err: any) {
    if (err.code === 11000) {
      throw new AppError("A promotion with this code already exists", 409);
    }
    throw new AppError(`Failed to create promotion: ${err.message}`, 500);
  }
}

export async function updatePromotion(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!isValidId(id))
    throw new ValidationError({ id: ["Invalid promotion ID"] });
  await connection();

  const data = req.body ?? {};
  const ownerScope = promotionOwnerScope(req);
  const existing: any = await Promotion.findOne({ _id: id, ...ownerScope }).lean();
  if (!existing) throw new AppError("Promotion not found", 404);
  const calculationType =
    data.calculationType ?? existing.promotionType?.calculationType;
  if (!Object.hasOwn(CALC_FIELDS, String(calculationType))) {
    throw new ValidationError({ calculationType: ["Choose a supported promotion type"] });
  }

  const update: any = {
    name: data.name ?? existing.name,
    description: data.description ?? existing.description,
    startDate: data.startDate ? new Date(data.startDate) : existing.startDate,
    endDate: data.endDate ? new Date(data.endDate) : existing.endDate,
    isActive: data.isActive ?? existing.isActive,
    priority: data.priority ?? existing.priority,
    promotionType: {
      ...(existing.promotionType ?? {}),
      name: String(calculationType).replace(/_/g, " "),
      code: calculationType,
      calculationType,
      properties: buildPropertySnapshot(String(calculationType)),
      isActive: true,
    },
    customerEligibility:
      data.customerEligibility ?? existing.customerEligibility,
    usageLimits: data.usageLimits ?? existing.usageLimits,
    stackable: data.stackable ?? existing.stackable,
    exclusiveWith: data.exclusiveWith ?? existing.exclusiveWith,
  };

  if (data.imageUrl !== undefined) update.imageUrl = data.imageUrl || "";
  if (data.scope !== undefined) update.scope = normalizeScope(data.scope);
  if (data.code !== undefined)
    update.code = data.code ? data.code.trim().toUpperCase() : null;
  if (data.propertyValues !== undefined) {
    update.propertyValues = new Map(
      Object.entries(data.propertyValues).filter(
        ([, v]) => v !== undefined && v !== null && v !== "",
      ),
    );
  }
  if (data.calculationType && data.calculationType !== existing.promotionType?.calculationType && data.propertyValues === undefined) {
    update.propertyValues = new Map(
      Object.entries(Object.fromEntries(
        (CALC_FIELDS[String(data.calculationType)] ?? [])
          .filter((field) => field.defaultValue !== undefined)
          .map((field) => [field.code, field.defaultValue]),
      )),
    );
  }

  if (data.scope !== undefined) {
    await validateSellerPromotionScope(req, update.scope);
  }
  if (data.exclusiveWith !== undefined) {
    await validateSellerExclusivePromotions(req, update.exclusiveWith);
  }
  if (data.exclusiveWith === undefined && req.seller) {
    // Existing references are already store-scoped; avoid reinterpreting the
    // request body as an empty mutual-exclusion list during partial updates.
    const refs = (existing.exclusiveWith ?? []).map(String);
    const count = refs.length
      ? await Promotion.countDocuments({ _id: { $in: refs }, ...ownerScope })
      : 0;
    if (count !== new Set(refs).size) {
      throw new ValidationError({ exclusiveWith: ["This promotion contains a reference outside this store."] });
    }
  }

  try {
    const updated = await Promotion.findOneAndUpdate(
      { _id: id, ...ownerScope },
      { $set: update },
      { new: true, runValidators: true },
    ).lean();
    if (!updated) throw new AppError("Promotion not found", 404);
    await syncPromotionProductRefs(updated._id, updated.scope?.productIds ?? []);
    invalidateRenderPromotionCache();
    void revalidateClientTags(["blocks", "promotions"]);
    res.json({ success: true, data: updated });
  } catch (err: any) {
    if (err.code === 11000) {
      throw new AppError("A promotion with this code already exists", 409);
    }
    throw err;
  }
}

export async function deletePromotion(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!isValidId(id))
    throw new ValidationError({ id: ["Invalid promotion ID"] });
  await connection();

  const usageCount = await PromotionUsage.countDocuments({ promotionId: id });
  if (usageCount > 0) {
    throw new AppError(
      `Cannot delete: this promotion has been redeemed ${usageCount} time(s). Deactivate it instead.`,
      409,
    );
  }

  const result = await Promotion.findOneAndDelete({ _id: id, ...promotionOwnerScope(req) }).lean();
  if (!result) throw new AppError("Promotion not found", 404);
  await syncPromotionProductRefs(result._id, []);
  invalidateRenderPromotionCache();
  void revalidateClientTags(["blocks", "promotions"]);
  res.json({ success: true });
}

export async function getPromotion(req: Request, res: Response): Promise<void> {
  const id = param(req, "id");
  if (!isValidId(id))
    throw new ValidationError({ id: ["Invalid promotion ID"] });
  await connection();

  const promotion = await Promotion.findOne({ _id: id, ...promotionOwnerScope(req) })
    .populate("customerEligibility.customerGroupIds")
    .populate("exclusiveWith")
    .populate("scope.productIds")
    .populate("scope.categoryIds")
    .populate("scope.brandIds")
    .populate("scope.collectionIds")
    .populate("scope.excludeProductIds")
    .lean();

  if (!promotion) throw new AppError("Promotion not found", 404);
  res.json({ data: promotion });
}

export async function listPromotions(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const skip = Math.max(0, Number(req.query.skip) || 0);

  const [data, total] = await Promise.all([
    Promotion.find(promotionOwnerScope(req)).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Promotion.countDocuments(promotionOwnerScope(req)),
  ]);

  res.json({ data: { data, total, limit, skip } });
}
