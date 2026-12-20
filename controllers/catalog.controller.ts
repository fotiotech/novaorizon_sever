import type { Request, Response } from "express";
import mongoose from "mongoose";
import Product from "../models/Product.js";
import Brand from "../models/Brand.js";
import SellerListing from "../models/SellerListing.js";
import Carrier from "../models/Carrier.js";
import Store from "../models/Store.js";
import Promotion from "../models/Promotion.js";
import { Block } from "../models/Block.js";
import { resolveBlock } from "../utils/block-resolve.js";
import {
  resolveRenderPricing,
  resolveRenderPromotions,
  resolveRenderPromotionsForProducts,
} from "../utils/render-promotions.js";
import { BLOCK_LOCATIONS } from "../config/content.constants.js";
import "../models/Brand.js";
import "../models/Category.js";
import "../models/Attribute.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { normalizeContentItem } from "../utils/content-resolve.js";
import { buildProductQueryFromScope } from "../utils/content-query.js";
import { promotionMatchesProduct } from "../utils/promotion-rules.js";
import { attachPromotionCollectionMembership } from "../utils/promotion-membership.js";
import { getStoreProductIdSet } from "../utils/store-catalog-scope.js";
import { localizeProduct, productLocale } from "../utils/product-locale.js";
import { loadStoreCarriersByStore } from "../utils/store-carriers.js";
import { loadStorePerformance } from "../utils/store-performance.js";
import {
  deriveStoreShipping,
  extractCarrierIds,
  storeCountryInfo,
} from "../utils/store-shipping.js";

/**
 * Public, read-only catalogue surface for the storefront.
 *
 * The admin API under /api/products is admin-gated; the storefront only ever
 * needs published products with public fields, so it gets its own small
 * controller instead of reusing the admin handlers.
 */

const HIDDEN_STATUSES: Array<"draft" | "inactive"> = ["draft", "inactive"];

const LIST_FIELDS =
  "name slug sku images price listPrice quantity brand categoryId tags status createdAt updatedAt hasVariants variants translations";

/** Add approved seller listings to the shared product response. The public
 * storefront uses the lowest-priced available listing as its default offer;
 * checkout validates stock and price again on the server.
 *
 * Admin listings pass `preserveCanonicalPricing` so they can display store
 * offers without replacing the catalog's own price/quantity figures. */
export async function attachSellerOffers(
  products: any[],
  storeId?: string,
  options: { preserveCanonicalPricing?: boolean } = {},
): Promise<void> {
  const preserveCanonicalPricing = options.preserveCanonicalPricing === true;
  if (!products.length) return;
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const listings: any[] = await SellerListing.find({
    productId: { $in: products.map((p) => p._id) },
    isActive: true,
    ...(storeId ? { sellerId: new mongoose.Types.ObjectId(storeId) } : {}),
  })
    .populate({
      path: "sellerId",
      select: "businessName slug status pickupAddress deliveryFee freeDeliveryThreshold deliveryRegions estimatedDeliveryDays deliveryInstructions ratingAverage ratingCount followerCount createdAt",
      match: { status: "approved" },
    })
    .lean();

  const grouped = new Map<string, any[]>();
  const storeIds = new Set<string>();
  const storesById = new Map<string, any>();
  for (const listing of listings) {
    if (!listing.sellerId) continue;
    const sellerKey = String(listing.sellerId._id);
    storeIds.add(sellerKey);
    if (!storesById.has(sellerKey)) storesById.set(sellerKey, listing.sellerId);
    const key = String(listing.productId);
    const rows = grouped.get(key) ?? [];
    rows.push(listing);
    grouped.set(key, rows);
  }
  const [carriersByStore, performanceByStore] = await Promise.all([
    loadStoreCarriersByStore([...storeIds]),
    loadStorePerformance([...storesById.values()]),
  ]);

  for (const [productId, rows] of grouped) {
    const product = byId.get(productId);
    if (!product) continue;
    const offers = rows.map((listing) => {
      const sellerId = String(listing.sellerId._id);
      const shipping = deriveStoreShipping(
        listing.sellerId,
        carriersByStore.get(sellerId) ?? [],
      );
      const country = storeCountryInfo(listing.sellerId);
      const performance = performanceByStore.get(sellerId) ?? {
        ratingAverage: Number(listing.sellerId.ratingAverage) || 0,
        ratingCount: Math.max(0, Number(listing.sellerId.ratingCount) || 0),
        followers: Math.max(0, Number(listing.sellerId.followerCount) || 0),
        completedOrders: 0,
        cancelledOrders: 0,
        activeProducts: 0,
        memberSince: listing.sellerId.createdAt
          ? new Date(listing.sellerId.createdAt).toISOString()
          : null,
      };
      return {
        _id: String(listing._id),
        sellerId,
        sellerName: listing.sellerId.businessName,
        sellerSlug: listing.sellerId.slug,
        sellerRatingAverage: Number(listing.sellerId.ratingAverage) || 0,
        sellerReviewCount: Number(listing.sellerId.ratingCount) || 0,
        sellerFollowerCount: Number(listing.sellerId.followerCount) || 0,
        sellerPerformance: performance,
        price: Number(listing.price) || 0,
        availableQuantity: Math.max(0, (Number(listing.quantity) || 0) - (Number(listing.reserved) || 0)),
        condition: listing.condition ?? "new",
        // Store shipping details are derived from the store's Carrier records.
        shippingCarriers: shipping.shippingCarriers,
        preferredCarrierIds: extractCarrierIds(listing.attributes?.carrier),
        deliveryFee: shipping.deliveryFee,
        freeDeliveryThreshold: shipping.freeDeliveryThreshold,
        deliveryRegions: shipping.deliveryRegions,
        estimatedDeliveryDays: shipping.estimatedDeliveryDays,
        deliveryInstructions: shipping.deliveryInstructions,
        pickupCountry: country.pickupCountry,
        pickupCountryName: country.pickupCountryName,
        variants: listing.variants ?? [],
      };
    });
    product.sellerOffers = offers;
    product.sellerOfferCount = offers.length;

    if (Array.isArray(product.variants) && product.variants.length > 0) {
      product.variants = product.variants.map((variant: any) => {
        const variantId = String(variant.variantId ?? variant._id ?? variant.sku ?? "");
        const variantOffers = offers
          .flatMap((offer: any) =>
            offer.variants
              .filter((entry: any) => entry.isActive !== false && String(entry.variantId) === variantId)
              .map((entry: any) => {
                // Checkout unions listing + variant preferred carriers, so the
                // public variant offer mirrors that precedence exactly.
                const preferredCarrierIds = Array.from(
                  new Set([
                    ...extractCarrierIds(offer.preferredCarrierIds),
                    ...extractCarrierIds(entry?.attributes?.carrier),
                  ]),
                );
                return {
                  ...entry,
                  sellerListingId: offer._id,
                  sellerId: offer.sellerId,
                  sellerName: offer.sellerName,
                  sellerSlug: offer.sellerSlug,
                  sellerRatingAverage: offer.sellerRatingAverage,
                  sellerReviewCount: offer.sellerReviewCount,
                  sellerFollowerCount: offer.sellerFollowerCount,
                  sellerPerformance: offer.sellerPerformance,
                  shippingCarriers: offer.shippingCarriers,
                  preferredCarrierIds,
                  deliveryFee: offer.deliveryFee,
                  freeDeliveryThreshold: offer.freeDeliveryThreshold,
                  deliveryRegions: offer.deliveryRegions,
                  estimatedDeliveryDays: offer.estimatedDeliveryDays,
                  deliveryInstructions: offer.deliveryInstructions,
                  pickupCountry: offer.pickupCountry,
                  pickupCountryName: offer.pickupCountryName,
                  availableQuantity: Math.max(0, Number(entry.quantity || 0) - Number(entry.reserved || 0)),
                };
              }),
          )
          .sort((a: any, b: any) => Number(a.price) - Number(b.price));
        // A listing with no variant records (root-level offer) applies to every
        // product variant. Fall back to the store offers so variant products
        // still expose their store profile and remain purchasable as offers.
        const fallbackOffers = variantOffers.length
          ? variantOffers
          : offers
              .filter(
                (offer: any) =>
                  !Array.isArray(offer.variants) || offer.variants.length === 0,
              )
              .map((offer: any) => ({
                ...offer,
                sellerListingId: offer.sellerListingId ?? offer._id,
              }));
        if (!fallbackOffers.length) return variant;
        if (preserveCanonicalPricing) {
          return { ...variant, sellerOffers: fallbackOffers };
        }
        const best = fallbackOffers.find((offer: any) => offer.availableQuantity > 0) ?? fallbackOffers[0];
        return {
          ...variant,
          price: best.price,
          quantity: best.availableQuantity,
          sellerListingId: best.sellerListingId,
          sellerId: best.sellerId,
          sellerName: best.sellerName,
          sellerOffers: fallbackOffers,
        };
      });
      if (!preserveCanonicalPricing) {
        product.quantity = product.variants.reduce(
          (sum: number, variant: any) => sum + Math.max(0, Number(variant.quantity) || 0),
          0,
        );
      }
    } else if (!preserveCanonicalPricing) {
      const sorted = [...offers].sort((a, b) => a.price - b.price);
      const best = sorted.find((offer) => offer.availableQuantity > 0) ?? sorted[0];
      if (best) {
        product.price = best.price;
        product.listPrice = best.price;
        product.quantity = best.availableQuantity;
        product.sellerListingId = best._id;
        product.sellerId = best.sellerId;
        product.sellerName = best.sellerName;
      }
    }
  }
}

function asString(value: unknown): string {
  return Array.isArray(value) ? String(value[0]) : String(value ?? "");
}

function validObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

/* ------------------------------ list ------------------------------------- */

export async function listPublicProducts(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(
    100,
    Math.max(1, Number(req.query.pageSize) || 24),
  );
  const skip = (page - 1) * pageSize;

  const filter: Record<string, any> = {
    status: { $nin: HIDDEN_STATUSES },
  };

  const storeId = asString(req.query.storeId);
  if (storeId) {
    if (!validObjectId(storeId)) {
      throw new ValidationError({ storeId: ["Invalid store ID"] });
    }
    const store = await Store.findOne({ _id: storeId, status: "approved" })
      .select("_id")
      .lean();
    if (!store) throw new AppError("Store not found", 404);
    const allowedProductIds = await getStoreProductIdSet(storeId);
    filter._id = { $in: [...allowedProductIds] };
  }

  const categoryId = asString(req.query.categoryId);
  if (categoryId && validObjectId(categoryId)) {
    filter.categoryId = new mongoose.Types.ObjectId(categoryId);
  }

  const brand = asString(req.query.brand);
  if (brand && validObjectId(brand)) {
    filter.brand = new mongoose.Types.ObjectId(brand);
  }

  const q = asString(req.query.q).trim();
  if (q) filter.name = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

  const sortField = asString(req.query.sort) || "createdAt";
  const sortDir: 1 | -1 = req.query.sortDir === "asc" ? 1 : -1;

  const [products, total] = await Promise.all([
    Product.find(filter)
      .select(LIST_FIELDS)
      .sort({ [sortField]: sortDir })
      .skip(skip)
      .limit(pageSize)
      .lean(),
    Product.countDocuments(filter),
  ]);
  await attachSellerOffers(products as any[], storeId || undefined);

  // Decorate the page with promotion summaries/prices once (batch).
  const fullDocs: any[] = await Product.find({
    _id: { $in: products.map((product: any) => product._id) },
  })
    .select("-embedding -embeddingText -embeddingModel")
    .lean();
  await attachSellerOffers(fullDocs, storeId || undefined);
  const promoMap = await resolveRenderPromotionsForProducts(fullDocs);
  for (const product of products as any[]) {
    const promotions = promoMap.get(String(product._id)) ?? [];
    product.promotions = promotions;
    product.pricing = resolveRenderPricing(product, promotions);
    if (promotions.length > 0) product.badge = promotions[0].label;
  }

  const locale = productLocale(req);
  res.json({
    data: {
      products: JSON.parse(
        JSON.stringify(
          locale
            ? (products as any[]).map((product) => localizeProduct(product, locale))
            : products,
        ),
      ),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  });
}

/* ------------------------------ detail ----------------------------------- */

export async function getPublicProduct(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const id = asString(req.params.id);
  if (!id) throw new ValidationError({ id: ["Product id required"] });

  const query = validObjectId(id)
    ? { _id: new mongoose.Types.ObjectId(id) }
    : { slug: id };

  const product: any = await Product.findOne(query)
    .populate("brand", "name url_slug logoUrl")
    .populate("categoryId", "name slug")
    .lean();

  if (!product || HIDDEN_STATUSES.includes(product.status as any)) {
    throw new AppError("Product not found", 404);
  }

  const storeId = asString(req.query.storeId);
  if (storeId) {
    if (!validObjectId(storeId)) {
      throw new ValidationError({ storeId: ["Invalid store ID"] });
    }
    const store = await Store.findOne({ _id: storeId, status: "approved" })
      .select("_id")
      .lean();
    if (!store) throw new AppError("Store not found", 404);
    const allowedProductIds = await getStoreProductIdSet(storeId);
    if (!allowedProductIds.has(String(product._id))) {
      throw new AppError("Product not found", 404);
    }
  }

  const plain: any = JSON.parse(JSON.stringify(product));
  await attachSellerOffers([plain], storeId || undefined);
  // The storefront reads `product.category` for breadcrumbs; expose the
  // populated category under both names.
  if (plain.categoryId && typeof plain.categoryId === "object") {
    plain.category = plain.categoryId;
  }

  plain.renderPromotions = await resolveRenderPromotions(plain).catch(
    (err) => {
      console.error("[promotions] render resolution failed", err);
      return [];
    },
  );
  plain.pricing = resolveRenderPricing(plain, plain.renderPromotions);

  res.json({ data: localizeProduct(plain, productLocale(req)) });
}

/* ----------------------------- related ----------------------------------- */

export async function listRelatedProducts(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const id = asString(req.params.id);
  if (!id || !validObjectId(id)) {
    throw new ValidationError({ id: ["Invalid product id"] });
  }

  const limit = Math.min(24, Math.max(1, Number(req.query.limit) || 8));

  const product: any = await Product.findById(id)
    .select("categoryId brand")
    .lean();
  if (!product) throw new AppError("Product not found", 404);

  const or: Record<string, any>[] = [];
  if (product.categoryId) or.push({ categoryId: product.categoryId });
  if (product.brand) or.push({ brand: product.brand });

  const relatedFilter: Record<string, any> = {
    _id: { $ne: product._id },
    status: { $nin: HIDDEN_STATUSES },
  };
  if (or.length > 0) relatedFilter.$or = or;

  const related = await Product.find(relatedFilter as any)
    .select(LIST_FIELDS)
    .limit(limit)
    .lean();

  const fullDocs: any[] = await Product.find({
    _id: { $in: related.map((product: any) => product._id) },
  })
    .select("-embedding -embeddingText -embeddingModel")
    .lean();
  await attachSellerOffers(fullDocs);
  const promoMap = await resolveRenderPromotionsForProducts(fullDocs);
  for (const product of related as any[]) {
    const promotions = promoMap.get(String(product._id)) ?? [];
    product.promotions = promotions;
    product.pricing = resolveRenderPricing(product, promotions);
    if (promotions.length > 0) product.badge = promotions[0].label;
  }

  const locale = productLocale(req);
  res.json({
    data: JSON.parse(
      JSON.stringify(
        locale
          ? (related as any[]).map((product) => localizeProduct(product, locale))
          : related,
      ),
    ),
  });
}
/* ------------------------------- brands ---------------------------------- */

export async function listPublicBrands(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const brands = await Brand.find({ status: { $ne: "inactive" } })
    .sort({ createdAt: -1 })
    .lean();

  res.json({ data: JSON.parse(JSON.stringify(brands)) });
}

export async function listPublicBrandProducts(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const id = asString(req.params.id);
  if (!id || !validObjectId(id)) {
    throw new ValidationError({ id: ["Invalid brand id"] });
  }

  const filter: Record<string, any> = {
    brand: new mongoose.Types.ObjectId(id),
    status: { $nin: HIDDEN_STATUSES },
  };
  const storeId = asString(req.query.storeId);
  if (storeId) {
    if (!validObjectId(storeId)) {
      throw new ValidationError({ storeId: ["Invalid store ID"] });
    }
    const store = await Store.findOne({ _id: storeId, status: "approved" })
      .select("_id")
      .lean();
    if (!store) throw new AppError("Store not found", 404);
    filter._id = { $in: [...(await getStoreProductIdSet(storeId))] };
  }
  const products = await Product.find(filter)
    .select(`${LIST_FIELDS} description shortDescription`)
    .sort({ createdAt: -1 })
    .lean();

  await attachSellerOffers(products as any[], storeId || undefined);

  const locale = productLocale(req);
  res.json({
    data: JSON.parse(
      JSON.stringify(
        locale
          ? (products as any[]).map((product) => localizeProduct(product, locale))
          : products,
      ),
    ),
  });
}

/** Public promotion detail with only currently active, eligible catalogue items. */
export async function getPublicPromotion(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const id = asString(req.params.id);
  if (!validObjectId(id)) {
    throw new ValidationError({ id: ["Invalid promotion ID"] });
  }

  const now = new Date();
  const storeId = asString(req.query.storeId);
  if (storeId) {
    if (!validObjectId(storeId)) {
      throw new ValidationError({ storeId: ["Invalid store ID"] });
    }
    const store = await Store.findOne({ _id: storeId, status: "approved" })
      .select("_id")
      .lean();
    if (!store) throw new AppError("Store not found", 404);
  }
  const ownerScope: Record<string, unknown> = storeId
    ? { storeId: new mongoose.Types.ObjectId(storeId) }
    : { storeId: { $exists: false } };

  const promotion: any = await Promotion.findOne({
    _id: id,
    isActive: true,
    startDate: { $lte: now },
    endDate: { $gte: now },
    ...ownerScope,
  }).lean();
  if (!promotion) throw new AppError("Promotion not found", 404);

  await attachPromotionCollectionMembership([promotion]);
  const query = buildProductQueryFromScope(promotion.scope);
  const allowedStoreProducts = storeId
    ? await getStoreProductIdSet(storeId)
    : null;
  const candidates = await Product.find({
    ...query,
    status: "active",
    ...(allowedStoreProducts ? { _id: { $in: [...allowedStoreProducts] } } : {}),
  })
    .select(LIST_FIELDS)
    .limit(1000)
    .lean();
  const eligibleDocs = candidates
    .filter((product: any) => promotionMatchesProduct(product, promotion))
    .slice(0, 100);
  await attachSellerOffers(eligibleDocs, storeId || undefined);
  const eligible = eligibleDocs.map((product: any) =>
    normalizeContentItem(product, "Product"),
  );

  const propertyValues = promotion.propertyValues instanceof Map
    ? Object.fromEntries(promotion.propertyValues)
    : promotion.propertyValues ?? {};
  const calculationType = promotion.promotionType?.calculationType ?? "";
  const discountValue = calculationType === "percentage"
    ? propertyValues.percentage
    : calculationType === "fixed_amount"
      ? propertyValues.amount
      : calculationType === "bundle_discount"
        ? propertyValues.discountAmount
        : null;

  res.json({
    data: {
      promotion: {
        _id: String(promotion._id),
        name: promotion.name,
        displayLabel: promotion.displayLabel ?? null,
        description: promotion.description ?? null,
        imageUrl: promotion.imageUrl ?? null,
        code: promotion.code ?? null,
        calculationType,
        discountValue:
          discountValue === null || discountValue === undefined
            ? null
            : Number.isFinite(Number(discountValue))
              ? Number(discountValue)
              : null,
        startDate: promotion.startDate,
        endDate: promotion.endDate,
      },
      products: eligible,
    },
  });
}
/* ------------------------------ carriers --------------------------------- */

/** Public carrier list — contact details are omitted. */
export async function listPublicCarriers(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const carriers = await Carrier.find({ storeId: null }).sort({ name: 1 }).lean();

  res.json({
    data: carriers.map((c: any) => ({
      _id: String(c._id),
      name: c.name,
      regionsServed: c.regionsServed ?? [],
      costWeight: c.costWeight ?? 0,
      freeDeliveryThreshold: c.freeDeliveryThreshold ?? null,
      deliveryInstructions: c.deliveryInstructions ?? null,
    })),
  });
}
/* ------------------------------- blocks ---------------------------------- */

/**
 * Localizes product cards inside resolved content blocks (home/pdp/store
 * rails). Items reference products by id, so the translation overlay happens
 * after block resolution.
 */
async function localizeBlockItems(
  blocks: any[],
  locale: string,
): Promise<any[]> {
  const items: any[] = [];
  for (const block of blocks) {
    if (Array.isArray(block?.items)) items.push(...block.items);
    if (Array.isArray(block?.tabs)) {
      for (const tab of block.tabs) {
        if (Array.isArray(tab?.items)) items.push(...tab.items);
      }
    }
  }
  const productItems = items.filter(
    (item: any) => item?.contentType === "Product" && item?._id,
  );
  if (productItems.length === 0) return blocks;

  const docs = await Product.find({
    _id: { $in: productItems.map((item: any) => item._id) },
  })
    .select("translations")
    .lean();
  const translations = new Map<string, any>(
    docs.map((doc: any) => [String(doc._id), doc.translations?.[locale]]),
  );

  for (const item of productItems) {
    const translated = translations.get(String(item._id));
    if (!translated) continue;
    if (typeof translated.name === "string" && translated.name.trim()) {
      item.name = translated.name;
    }
    if (
      typeof translated.shortDescription === "string" &&
      translated.shortDescription.trim()
    ) {
      item.description = translated.shortDescription;
    }
  }
  return blocks;
}

/**
 * GET /api/catalog/blocks?location=Home
 *
 * Returns the *resolved* blocks for a storefront location: items and banners
 * are expanded server-side so the frontend only has to render them.
 */
export async function listResolvedBlocks(
  req: Request,
  res: Response,
): Promise<void> {
  const requestedLocation = String(req.query.location ?? "");
  const location = requestedLocation === "ProductRelated" ? "pdp" : requestedLocation;
  if (!BLOCK_LOCATIONS.includes(location as any)) {
    throw new ValidationError({ location: ["Invalid block location"] });
  }

  await connection();

  let workspaceStoreId: string | undefined;
  if (location === "Store") {
    const requestedStoreId = String(req.query.storeId ?? "");
    if (!mongoose.Types.ObjectId.isValid(requestedStoreId)) {
      res.json({ data: [] });
      return;
    }
    const store = await Store.findOne({ _id: requestedStoreId, status: "approved" })
      .select("_id")
      .lean();
    if (!store) {
      res.json({ data: [] });
      return;
    }
    workspaceStoreId = String(store._id);
  }

  const docs = await Block.find({
    ...(workspaceStoreId
      ? { storeId: new mongoose.Types.ObjectId(workspaceStoreId) }
      : { storeId: { $exists: false } }),
    location: {
      $in:
        location === "pdp"
          ? ["pdp", "ProductRelated"]
          : [location],
    } as any,
    status: "active",
  })
    .sort({ order: 1, created_at: -1 })
    .lean();

  const resolved = await Promise.all(
    docs.map((doc: any) =>
      resolveBlock(doc, { userId: req.user?.id, storeId: workspaceStoreId }).catch((err) => {
        console.error("[blocks] resolve failed:", doc._id, err);
        return null;
      }),
    ),
  );

  const blocks = resolved.filter(
    (r: any) =>
      r !== null &&
      ((r.items?.length ?? 0) > 0 || (r.banners?.length ?? 0) > 0),
  );

  const locale = productLocale(req);
  const localized = locale ? await localizeBlockItems(blocks, locale) : blocks;
  res.json({ data: JSON.parse(JSON.stringify(localized)) });
}
