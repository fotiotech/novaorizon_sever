import type { Request, Response } from "express";
import mongoose from "mongoose";
import { CALC_FIELDS } from "../config/calc-fields.js";
import { COLLECTION_MANUAL_LIMIT } from "../config/collection-types.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import Collection from "../models/Collection.js";
import Product from "../models/Product.js";
import Promotion from "../models/Promotion.js";
import SellerListing from "../models/SellerListing.js";
import { connection } from "../config/db.js";
import { invalidateRenderPromotionCache } from "../utils/render-promotions.js";
import { invalidatePromotionCollectionCache } from "../utils/promotion-membership.js";
import { syncPromotionProductRefs } from "../utils/promotion-sync.js";
import { revalidateClientTags } from "../utils/revalidate-client.js";

function storeObjectId(req: Request): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(req.seller!.id);
}

function parseProductIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = [...new Set(raw.map((value) => String(value).trim()))];
  if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
    throw new ValidationError({ products: ["One or more products are invalid."] });
  }
  if (ids.length > COLLECTION_MANUAL_LIMIT) {
    throw new ValidationError({
      products: [`Select no more than ${COLLECTION_MANUAL_LIMIT} products.`],
    });
  }
  return ids;
}

async function getStoreProductOptions(storeId: mongoose.Types.ObjectId) {
  const [created, listed] = await Promise.all([
    Product.find({ createdBySellerId: storeId, status: "active" })
      .select("+createdBySellerId name slug images price")
      .lean(),
    SellerListing.find({ sellerId: storeId, isActive: true })
      .distinct("productId"),
  ]);
  const ids = new Set<string>([
    ...created.map((product: any) => String(product._id)),
    ...listed.map((id: any) => String(id)),
  ]);
  if (ids.size === 0) return [];
  const products: any[] = await Product.find({
    _id: { $in: [...ids] },
    status: "active",
  })
    .select("name slug images price")
    .sort({ name: 1 })
    .lean();
  return products.map((product) => ({
    _id: String(product._id),
    name: product.name,
    slug: product.slug,
    image: product.images?.[0] ?? null,
    price: Number(product.price) || 0,
  }));
}

async function assertStoreProducts(
  storeId: mongoose.Types.ObjectId,
  productIds: string[],
): Promise<void> {
  if (productIds.length === 0) {
    throw new ValidationError({ products: ["Select at least one product."] });
  }
  const allowed = new Set(
    (await getStoreProductOptions(storeId)).map((product) => product._id),
  );
  const unavailable = productIds.filter((id) => !allowed.has(id));
  if (unavailable.length > 0) {
    throw new AppError(
      "Collections and promotions can include only active products created by or listed in this store.",
      403,
    );
  }
}

export async function getMyStorefrontContent(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const storeId = storeObjectId(req);
  const [products, collections, promotions] = await Promise.all([
    getStoreProductOptions(storeId),
    Collection.find({ storeId, targetType: "Product" })
      .populate("items", "name slug images")
      .sort({ order: 1, created_at: -1 })
      .lean(),
    Promotion.find({ storeId }).sort({ createdAt: -1 }).lean(),
  ]);

  res.json({
    data: {
      products,
      collections: collections.map((collection: any) => ({
        ...collection,
        _id: String(collection._id),
        storeId: String(collection.storeId),
        items: (collection.items ?? []).map((product: any) => ({
          _id: String(product?._id ?? ""),
          name: product?.name ?? "Unavailable product",
          slug: product?.slug ?? "",
          image: product?.images?.[0] ?? null,
        })),
      })),
      promotions: promotions.map((promotion: any) => ({
        ...promotion,
        _id: String(promotion._id),
        storeId: String(promotion.storeId),
        scope: {
          ...promotion.scope,
          productIds: (promotion.scope?.productIds ?? []).map(String),
        },
        propertyValues:
          promotion.propertyValues instanceof Map
            ? Object.fromEntries(promotion.propertyValues)
            : promotion.propertyValues ?? {},
      })),
    },
  });
}

export async function createMyStoreCollection(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const storeId = storeObjectId(req);
  const name = String(req.body?.name ?? "").trim();
  const description = String(req.body?.description ?? "").trim().slice(0, 500);
  const productIds = parseProductIds(req.body?.productIds);
  if (name.length < 2 || name.length > 100) {
    throw new ValidationError({ name: ["Use a name between 2 and 100 characters."] });
  }
  await assertStoreProducts(storeId, productIds);

  try {
    const collection = await Collection.create({
      storeId,
      createdBy: new mongoose.Types.ObjectId(req.user!.id),
      name,
      description: description || null,
      type: "manual",
      targetType: "Product",
      items: productIds.map((id) => new mongoose.Types.ObjectId(id)),
      rules: [],
      status: req.body?.status === "inactive" ? "inactive" : "active",
      order: Math.max(0, Number(req.body?.order) || 0),
      ctaStyle: "none",
    });
    invalidatePromotionCollectionCache();
    invalidateRenderPromotionCache();
    res.status(201).json({ data: collection.toObject() });
  } catch (error: any) {
    if (error?.code === 11000) {
      throw new AppError("This store already has a collection with that name.", 409);
    }
    throw error;
  }
}

export async function updateMyStoreCollection(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const storeId = storeObjectId(req);
  const id = String(req.params.collectionId ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ collectionId: ["Invalid collection ID."] });
  }
  const collection = await Collection.findOne({ _id: id, storeId });
  if (!collection) throw new AppError("Collection not found.", 404);

  const body = req.body ?? {};
  const name = String(body.name ?? collection.name).trim();
  const productIds = parseProductIds(body.productIds ?? collection.items.map(String));
  if (name.length < 2 || name.length > 100) {
    throw new ValidationError({ name: ["Use a name between 2 and 100 characters."] });
  }
  await assertStoreProducts(storeId, productIds);
  collection.set({
    name,
    description: String(body.description ?? collection.description ?? "")
      .trim()
      .slice(0, 500) || null,
    items: productIds.map((productId) => new mongoose.Types.ObjectId(productId)),
    status: body.status === "inactive" ? "inactive" : "active",
    order: Math.max(0, Number(body.order ?? collection.order) || 0),
  });
  try {
    await collection.save();
  } catch (error: any) {
    if (error?.code === 11000) {
      throw new AppError("This store already has a collection with that name.", 409);
    }
    throw error;
  }
  invalidatePromotionCollectionCache();
  invalidateRenderPromotionCache();
  res.json({ data: collection.toObject() });
}

export async function deleteMyStoreCollection(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const id = String(req.params.collectionId ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ collectionId: ["Invalid collection ID."] });
  }
  const deleted = await Collection.findOneAndDelete({
    _id: id,
    storeId: storeObjectId(req),
  });
  if (!deleted) throw new AppError("Collection not found.", 404);
  invalidatePromotionCollectionCache();
  invalidateRenderPromotionCache();
  res.json({ data: { success: true } });
}

function promotionDetails(calculationType: string, value: number): any {
  if (calculationType === "percentage") {
    return {
      label: `${value}% off`,
      values: { percentage: value },
      properties: [
        {
          code: "percentage",
          name: "Discount percentage",
          type: "number",
          isRequired: true,
          isMultiple: false,
          options: [],
          defaultValue: value,
          validation: { min: 1, max: 100 },
          sortOrder: 0,
        },
      ],
    };
  }
  return {
    label: `${Math.round(value).toLocaleString("en-US")} CFA off`,
    values: { amount: value },
    properties: CALC_FIELDS.fixed_amount.map((field, sortOrder) => ({
      ...field,
      isMultiple: false,
      sortOrder,
    })),
  };
}

function readPromotionInput(body: any) {
  const name = String(body?.name ?? "").trim();
  const description = String(body?.description ?? "").trim().slice(0, 500);
  const calculationType = String(body?.calculationType ?? "percentage");
  const value = Number(body?.value);
  const startDate = new Date(body?.startDate);
  const endDate = new Date(body?.endDate);
  const productIds = parseProductIds(body?.productIds);

  if (name.length < 2 || name.length > 100) {
    throw new ValidationError({ name: ["Use a name between 2 and 100 characters."] });
  }
  if (!["percentage", "fixed_amount"].includes(calculationType)) {
    throw new ValidationError({ calculationType: ["Choose percentage or fixed amount."] });
  }
  if (!Number.isFinite(value) || value <= 0 || (calculationType === "percentage" && value > 100)) {
    throw new ValidationError({ value: [calculationType === "percentage" ? "Enter a percentage from 1 to 100." : "Enter an amount greater than zero."] });
  }
  if (!Number.isFinite(startDate.getTime()) || !Number.isFinite(endDate.getTime()) || endDate <= startDate) {
    throw new ValidationError({ dates: ["The end date must be after the start date."] });
  }

  return {
    name,
    description,
    calculationType,
    value,
    startDate,
    endDate,
    productIds,
    code: String(body?.code ?? "").trim().toUpperCase().slice(0, 40) || undefined,
  };
}

function sellerPromotionScope(productIds: string[]): any {
  return {
    appliesTo: "selected",
    match: "all",
    rules: [],
    productIds: productIds.map((id) => new mongoose.Types.ObjectId(id)),
    categoryIds: [],
    brandIds: [],
    collectionIds: [],
    excludeProductIds: [],
  };
}

export async function createMyStorePromotion(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const input = readPromotionInput(req.body);
  const storeId = storeObjectId(req);
  await assertStoreProducts(storeId, input.productIds);
  const details = promotionDetails(input.calculationType, input.value);
  try {
    const promotion: any = await Promotion.create({
      storeId,
      createdBy: new mongoose.Types.ObjectId(req.user!.id),
      updatedBy: new mongoose.Types.ObjectId(req.user!.id),
      name: input.name,
      description: input.description || null,
      code: input.code,
      startDate: input.startDate,
      endDate: input.endDate,
      isActive: true,
      priority: 0,
      promotionType: {
        name: details.label,
        code: input.calculationType,
        calculationType: input.calculationType,
        properties: details.properties,
        isActive: true,
      },
      scope: sellerPromotionScope(input.productIds),
      propertyValues: new Map(Object.entries(details.values)),
      customerEligibility: {
        allCustomers: true,
        customerGroupIds: [],
        minOrderAmount: 0,
      },
      usageLimits: { totalUses: null, perCustomer: null, perOrder: 1 },
      stackable: false,
      exclusiveWith: [],
    } as any);
    await syncPromotionProductRefs(promotion._id, promotion.scope.productIds);
    invalidateRenderPromotionCache();
    void revalidateClientTags(["blocks", "promotions", "products"]);
    res.status(201).json({ data: promotion.toObject() });
  } catch (error: any) {
    if (error?.code === 11000) {
      throw new AppError("That promotion code is already in use.", 409);
    }
    throw error;
  }
}

export async function updateMyStorePromotion(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const id = String(req.params.promotionId ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ promotionId: ["Invalid promotion ID."] });
  }
  const promotion = await Promotion.findOne({
    _id: id,
    storeId: storeObjectId(req),
  });
  if (!promotion) throw new AppError("Promotion not found.", 404);
  const storedValue = promotion.propertyValues instanceof Map
    ? promotion.propertyValues.get(promotion.promotionType.calculationType === "percentage" ? "percentage" : "amount")
    : (promotion.propertyValues as any)?.[promotion.promotionType.calculationType === "percentage" ? "percentage" : "amount"];
  const input = readPromotionInput({
    ...req.body,
    name: req.body?.name ?? promotion.name,
    description: req.body?.description ?? promotion.description,
    calculationType: req.body?.calculationType ?? promotion.promotionType.calculationType,
    value: req.body?.value ?? storedValue,
    productIds: req.body?.productIds ?? promotion.scope.productIds.map(String),
    startDate: req.body?.startDate ?? promotion.startDate,
    endDate: req.body?.endDate ?? promotion.endDate,
    code: req.body?.code ?? promotion.code,
  });
  await assertStoreProducts(storeObjectId(req), input.productIds);
  const details = promotionDetails(input.calculationType, input.value);
  promotion.set({
    updatedBy: new mongoose.Types.ObjectId(req.user!.id),
    name: input.name,
    description: input.description || null,
    code: input.code,
    startDate: input.startDate,
    endDate: input.endDate,
    isActive: req.body?.isActive !== false,
    promotionType: {
      name: details.label,
      code: input.calculationType,
      calculationType: input.calculationType,
      properties: details.properties,
      isActive: true,
    },
    scope: sellerPromotionScope(input.productIds),
    propertyValues: new Map(Object.entries(details.values)),
  });
  try {
    await promotion.save();
  } catch (error: any) {
    if (error?.code === 11000) {
      throw new AppError("That promotion code is already in use.", 409);
    }
    throw error;
  }
  await syncPromotionProductRefs(promotion._id, promotion.scope.productIds);
  invalidateRenderPromotionCache();
  void revalidateClientTags(["blocks", "promotions", "products"]);
  res.json({ data: promotion.toObject() });
}

export async function deleteMyStorePromotion(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const id = String(req.params.promotionId ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ promotionId: ["Invalid promotion ID."] });
  }
  const deleted = await Promotion.findOneAndUpdate(
    { _id: id, storeId: storeObjectId(req) },
    { $set: { isActive: false } },
    { new: true },
  );
  if (!deleted) throw new AppError("Promotion not found.", 404);
  invalidateRenderPromotionCache();
  void revalidateClientTags(["blocks", "promotions", "products"]);
  res.json({ data: { success: true } });
}
