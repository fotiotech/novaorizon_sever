// utils/block-resolve.ts — block → renderable items (ported from the client app)
import mongoose from "mongoose";
import {
  resolveCollection,
  normalizeContentItem,
  type NormalizedContentItem,
} from "./content-resolve.js";
import { getEntityConfig } from "./entity-registry.js";
import { buildProductQueryFromScope } from "./content-query.js";
import Product from "../models/Product.js";
import { attachPromotionCollectionMembership } from "./promotion-membership.js";
import { promotionMatchesProduct } from "./promotion-rules.js";
import { decorateItemsWithPromotions } from "./render-promotions.js";
import {
  type BlockAnimation,
  type BlockAlignment,
  type BlockLocation,
  type BlockSourceStyles,
  type BlockTheme,
  type CardShape,
  type CardRatio,
  type CardSize,
  type CardLayout,
  type TitlePosition,
  type ImagePosition,
} from "../config/content.constants.js";
import {
  blockPresentation,
  flattenPresentation,
} from "./block-presentation.js";
import { getStoreProductIdSet } from "./store-catalog-scope.js";

export interface ResolveCtx {
  userId?: string;
  storeId?: string;
}

export interface ResolvedHeading {
  title: string;
  subtitle: string;
  showHeading: boolean;
}

export interface ResolvedCta {
  text: string;
  link: string;
  style: "none" | "link" | "button";
}

export interface ResolvedDisplayConfig {
  theme: BlockTheme;
  columns: number;
  gap: number;
  borderless: boolean;
  rounded: boolean;
  shadow: boolean;
  alignment: BlockAlignment;
  animation: BlockAnimation;
  cardShape: CardShape;
  cardRatio: CardRatio;
  cardSize: CardSize;
  cardLayout: CardLayout;
  titlePosition: TitlePosition;
  imagePosition: ImagePosition;
  backgroundColor: string;
  textColor: string;
}

export type ResolvedSourceStyles = BlockSourceStyles;

export interface ResolvedBlock {
  block: {
    _id: string;
    name: string;
    location: BlockLocation;
    display: string;
    heading: ResolvedHeading;
    displayConfig: ResolvedDisplayConfig;
    sourceStyles: ResolvedSourceStyles;
    cta: ResolvedCta;
    limit: number;
  };
  items: NormalizedContentItem[];
  tabs?: ResolvedBlockTab[];
}

export interface ResolvedBlockTab {
  name: string;
  contentType: NormalizedContentItem["contentType"];
  items: NormalizedContentItem[];
}

/* -------------------------------------------------------------------------- */
/*                             Source resolvers                               */
/* -------------------------------------------------------------------------- */

async function resolveManualSource(
  source: any,
  limit: number,
  storeId?: string,
): Promise<NormalizedContentItem[]> {
  const raw: { refModel: string; refId: string }[] = Array.isArray(source.items)
    ? source.items
    : [];
  if (raw.length === 0) return [];

  const grouped = new Map<string, string[]>();
  const allowedStoreProducts = storeId ? await getStoreProductIdSet(storeId) : null;
  for (const it of raw) {
    if (!it?.refModel || !it?.refId) continue;
    if (allowedStoreProducts && (it.refModel !== "Product" || !allowedStoreProducts.has(String(it.refId)))) continue;
    const list = grouped.get(it.refModel) ?? [];
    list.push(String(it.refId));
    grouped.set(it.refModel, list);
  }

  const cache = new Map<string, any>();
  await Promise.all(
    [...grouped].map(async ([refModel, ids]) => {
      const cfg = getEntityConfig(refModel);
      if (!cfg) return;
      const docs = await cfg.model
        .find({
          _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
        })
        .lean();
      for (const d of docs as any[]) {
        cache.set(`${refModel}:${String(d._id)}`, d);
      }
    }),
  );

  const out: NormalizedContentItem[] = [];
  for (const it of raw.slice(0, limit)) {
    const doc = cache.get(`${it.refModel}:${String(it.refId)}`);
    if (doc) out.push(normalizeContentItem(doc, it.refModel as any));
  }
  return out;
}

async function resolveCategorySource(
  source: any,
  limit: number,
  storeId?: string,
): Promise<NormalizedContentItem[]> {
  if (!source.categoryId) return [];
  const allowedStoreProducts = storeId ? await getStoreProductIdSet(storeId) : null;
  if (allowedStoreProducts && allowedStoreProducts.size === 0) return [];
  const docs = await Product.find({
    status: "active",
    ...(allowedStoreProducts ? { _id: { $in: [...allowedStoreProducts] } } : {}),
    categoryId: {
      $in: [new mongoose.Types.ObjectId(String(source.categoryId))],
    },
  })
    .limit(limit)
    .lean();
  return (docs as any[]).map((d) => normalizeContentItem(d, "Product"));
}

async function resolvePromotionSource(
  source: any,
  limit: number,
  storeId?: string,
): Promise<NormalizedContentItem[]> {
  if (!source.promotionId) return [];
  const cfg = getEntityConfig("Promotion");
  if (!cfg) return [];

  const promo: any = await cfg.model.findOne({
    _id: source.promotionId,
    ...(storeId ? { storeId: new mongoose.Types.ObjectId(storeId) } : { storeId: { $exists: false } }),
  }).lean();
  if (!promo) return [];

  if (source.promotionMode === "self") {
    const item: any = normalizeContentItem(promo, "Promotion");
    if (!item.image) item.image = promo.imageUrl ?? null;
    const propertyValues = promo.propertyValues instanceof Map
      ? Object.fromEntries(promo.propertyValues)
      : (promo.propertyValues ?? {});
    const type = promo.promotionType?.calculationType;
    const value = type === "percentage"
      ? propertyValues.percentage
      : type === "fixed_amount"
        ? propertyValues.amount
        : type === "bundle_discount"
          ? propertyValues.discountAmount
          : null;
    const label =
      type === "percentage"
        ? `${value ?? 0}% off`
        : type === "fixed_amount"
          ? `${value ?? 0} off`
          : type === "buy_x_get_y"
            ? `Buy ${propertyValues.buyQuantity ?? 1} get ${propertyValues.getQuantity ?? 1}`
            : type === "free_shipping"
              ? "Free shipping"
              : type === "bundle_discount"
                ? "Bundle discount"
                : null;

    item.badge = promo.displayLabel ?? promo.name ?? null;
    item.subline = label;
    item.promotions = [
      {
        _id: String(promo._id),
        name: promo.name,
        label: promo.displayLabel ?? promo.name,
        displayLabel: promo.displayLabel ?? null,
        description: promo.description ?? null,
        code: promo.code ?? null,
        calculationType: type ?? "percentage",
        discount: value ?? null,
        buyQuantity: propertyValues.buyQuantity ?? null,
        getQuantity: propertyValues.getQuantity ?? null,
        startDate: promo.startDate ? new Date(promo.startDate).toISOString() : "",
        endDate: promo.endDate ? new Date(promo.endDate).toISOString() : "",
      },
    ];
    return [item];
  }

  await attachPromotionCollectionMembership([promo]);
  const query = buildProductQueryFromScope(promo.scope);
  const allowedStoreProducts = storeId ? await getStoreProductIdSet(storeId) : null;
  if (allowedStoreProducts && allowedStoreProducts.size === 0) return [];
  const docs = await Product.find({
    status: "active",
    ...query,
    ...(allowedStoreProducts ? { _id: { $in: [...allowedStoreProducts] } } : {}),
  })
    .select("-embedding -embeddingText -embeddingModel")
    .limit(Math.max(limit * 20, 2000))
    .lean();
  return docs
    .filter((product: any) => promotionMatchesProduct(product, promo))
    .slice(0, limit)
    .map((product: any) => normalizeContentItem(product, "Product"));
}

async function resolveTabContent(
  item: NormalizedContentItem,
  ctx: ResolveCtx,
  limit: number,
): Promise<NormalizedContentItem[]> {
  if (!mongoose.Types.ObjectId.isValid(item._id)) return [item];
  const id = new mongoose.Types.ObjectId(item._id);

  switch (item.contentType) {
    case "Product":
    case "Page":
      return [item];
    case "Collection":
      return resolveCollection(id, { userId: ctx.userId, storeId: ctx.storeId }, limit);
    case "Category":
      return resolveCategorySource({ categoryId: id }, limit, ctx.storeId);
    case "Promotion":
      return resolvePromotionSource(
        { promotionId: id, promotionMode: "products" },
        limit,
        ctx.storeId,
      );
    case "Brand": {
      const allowedStoreProducts = ctx.storeId ? await getStoreProductIdSet(ctx.storeId) : null;
      const products = await Product.find({
        brand: id,
        ...(allowedStoreProducts ? { _id: { $in: [...allowedStoreProducts] } } : {}),
      }).limit(limit).lean();
      return (products as any[]).map((product) =>
        normalizeContentItem(product, "Product"),
      );
    }
    default:
      return [item];
  }
}

/* -------------------------------------------------------------------------- */
/*                                 resolveBlock                               */
/* -------------------------------------------------------------------------- */

export async function resolveBlock(
  raw: any,
  ctx: ResolveCtx = {},
): Promise<ResolvedBlock | null> {
  if (!raw || raw.status !== "active") return null;

  // Presentation is stored per display/source ("presentation"), with a legacy
  // fallback for rows written before the split. The renderer keeps consuming a
  // flat shape, so it does not need to know about the storage layout.
  const { displayConfig: flatDisplay, sourceStyles: flatSource } =
    flattenPresentation(blockPresentation(raw));

  const displayConfig = flatDisplay as ResolvedDisplayConfig;
  const sourceStyles = flatSource as ResolvedSourceStyles;

  const heading: ResolvedHeading = {
    title: raw.heading?.title ?? "",
    subtitle: raw.heading?.subtitle ?? "",
    showHeading: raw.heading?.showHeading !== false,
  };

  const cta: ResolvedCta = {
    text: raw.cta?.text ?? "",
    link: raw.cta?.link ?? "",
    style: (raw.cta?.style ?? "none") as ResolvedCta["style"],
  };

  const source = raw.source ?? {};

  const blockMeta = {
    _id: String(raw._id),
    name: raw.name ?? "",
    location: raw.location,
    display: raw.display ?? "grid",
    sourceType: source.type ?? "",
    heading,
    displayConfig,
    sourceStyles,
    cta,
    limit: Math.min(Number(raw.limit) || 12, 60),
  };

  let items: NormalizedContentItem[] = [];
  const limit = blockMeta.limit;

  switch (source.type) {
    case "collection":
      if (source.collectionId) {
        items = await resolveCollection(
          source.collectionId,
          { userId: ctx.userId, storeId: ctx.storeId },
          limit,
        );
      }
      break;
    case "category":
      items = await resolveCategorySource(source, limit, ctx.storeId);
      break;
    case "promotion":
      items = await resolvePromotionSource(source, limit, ctx.storeId);
      break;
    case "manual":
      items = await resolveManualSource(source, limit, ctx.storeId);
      break;
    default:
      return null;
  }

  items = await decorateItemsWithPromotions(items, {
    showBadge: source.type === "promotion",
  }).catch((err) => {
    console.error("[promotions] block decoration failed", err);
    return items;
  });

  const tabs =
    blockMeta.display === "carousel-tabs" &&
    (source.type === "collection" || source.type === "manual")
      ? await Promise.all(
          items.map(async (item) => ({
            name: item.name,
            contentType: item.contentType,
            items: await resolveTabContent(item, ctx, limit),
          })),
        )
      : undefined;

  return { block: blockMeta, items, ...(tabs ? { tabs } : {}) };
}
