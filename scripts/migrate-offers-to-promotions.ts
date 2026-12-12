/**
 * Consolidate legacy Offer documents into Promotion and move product links
 * into the canonical promotion scope.
 *
 * Dry run: pnpm migrate:offers-to-promotions
 * Apply:    pnpm migrate:offers-to-promotions -- --apply
 *
 * The legacy `offers` collection is retained as an archive. This script is
 * idempotent and records each Offer -> Promotion mapping on the archived
 * document so a retry continues with the same IDs.
 */
import { createHash } from "node:crypto";
import mongoose from "mongoose";
import { connection } from "../config/db.js";
import { CALC_FIELDS } from "../config/calc-fields.js";

type AnyDoc = Record<string, any> & { _id: mongoose.Types.ObjectId };

function id(value: any): string {
  return String(value?._id ?? value);
}

function ids(values: any[] = []): mongoose.Types.ObjectId[] {
  return [...new Set(values.map(id).filter((value) => mongoose.Types.ObjectId.isValid(value)))]
    .map((value) => new mongoose.Types.ObjectId(value));
}

function promotionTypeFor(offer: AnyDoc, existing?: AnyDoc): string {
  const current = existing?.promotionType?.calculationType;
  if (Object.hasOwn(CALC_FIELDS, current ?? "")) return current;
  const types: Record<string, string> = {
    percentage: "percentage",
    fixed: "fixed_amount",
    bogo: "buy_x_get_y",
    free_shipping: "free_shipping",
    bundle: "bundle_discount",
  };
  return types[offer.type] ?? "percentage";
}

function valuesFor(offer: AnyDoc, calculationType: string): Record<string, any> {
  switch (calculationType) {
    case "percentage":
      return { percentage: Number(offer.discountValue) || 0 };
    case "fixed_amount":
      return { amount: Number(offer.discountValue) || 0 };
    case "buy_x_get_y":
      return {
        buyQuantity: Number(offer.buyQuantity) || 1,
        getQuantity: Number(offer.getQuantity) || 1,
      };
    case "bundle_discount":
      return {
        discountAmount: Number(offer.discountValue) || 0,
        bundleQuantity: Number(offer.bundleQuantity) || 1,
        productIds: ids([
          ...(offer.eligibility?.productIds ?? []),
          ...(offer.conditions?.eligibleProducts ?? []),
        ]),
      };
    default:
      return {};
  }
}

function hasEligibility(value: any): boolean {
  return ["productIds", "categoryIds", "brandIds", "collectionIds"].some(
    (key) => (value?.[key]?.length ?? 0) > 0,
  ) || (value?.rules?.length ?? 0) > 0;
}

function migratedRuleFields(rules: any[], offer: AnyDoc): any[] {
  const calculationType = promotionTypeFor(offer);
  const discountField = calculationType === "percentage"
    ? "percentage"
    : calculationType === "fixed_amount"
      ? "amount"
      : calculationType === "bundle_discount"
        ? "discountAmount"
        : "amount";
  const fields: Record<string, string> = {
    "offer.type": "promotion.calculationType",
    "offer.name": "promotion.name",
    "offer.discountValue": `promotion.propertyValues.${discountField}`,
    "offer.buyQuantity": "promotion.propertyValues.buyQuantity",
    "offer.getQuantity": "promotion.propertyValues.getQuantity",
    "offer.bundleQuantity": "promotion.propertyValues.bundleQuantity",
  };
  return (Array.isArray(rules) ? rules : []).map((rule) => ({
    ...rule,
    field: fields[String(rule?.field)] ?? rule?.field,
  }));
}

function normalizeOldScope(scope: any, offer: AnyDoc): Record<string, any> {
  const appliesTo = scope?.appliesTo ?? "all";
  return {
    appliesTo: appliesTo === "all" ? "all" : "selected",
    match: scope?.match === "any" ? "any" : "all",
    rules: migratedRuleFields(scope?.rules, offer),
    productIds: ids(scope?.productIds),
    categoryIds: ids(scope?.categoryIds),
    brandIds: ids(scope?.brandIds),
    collectionIds: ids(scope?.collectionIds),
    excludeProductIds: ids(scope?.excludeProductIds),
  };
}

function migratedScope(offer: AnyDoc, promotion?: AnyDoc): Record<string, any> {
  const old = offer.eligibility ?? {};
  const legacyProducts = [
    ...(old.productIds ?? []),
    ...(offer.conditions?.eligibleProducts ?? []),
  ];
  const candidate = {
    productIds: ids(legacyProducts),
    categoryIds: ids(old.categoryIds),
    brandIds: ids(old.brandIds),
    collectionIds: ids(old.collectionIds),
    match: old.match === "any" ? "any" : "all",
    rules: migratedRuleFields(old.rules, offer),
  };
  const existingScope = normalizeOldScope(promotion?.scope, offer);
  const merged = {
    match: candidate.rules.length > 0 ? candidate.match : existingScope.match,
    rules: candidate.rules.length > 0 ? candidate.rules : existingScope.rules,
    productIds: ids([...(existingScope.productIds ?? []), ...candidate.productIds]),
    categoryIds: ids([...(existingScope.categoryIds ?? []), ...candidate.categoryIds]),
    brandIds: ids([...(existingScope.brandIds ?? []), ...candidate.brandIds]),
    collectionIds: ids([...(existingScope.collectionIds ?? []), ...candidate.collectionIds]),
    excludeProductIds: ids([
      ...(existingScope.excludeProductIds ?? []),
      ...(old.excludeProductIds ?? []),
    ]),
  };
  if (hasEligibility(merged) || existingScope.appliesTo === "selected") {
    return { appliesTo: "selected", ...merged };
  }
  return { appliesTo: "all", ...merged };
}

function deterministicObjectId(sourceId: string, occupied: Set<string>): mongoose.Types.ObjectId {
  for (let attempt = 0; ; attempt += 1) {
    const hex = createHash("sha256")
      .update(`legacy-offer:${sourceId}:${attempt}`)
      .digest("hex")
      .slice(0, 24);
    if (!occupied.has(hex)) {
      occupied.add(hex);
      return new mongoose.Types.ObjectId(hex);
    }
  }
}

function promotionDocument(
  offer: AnyDoc,
  promotionId: mongoose.Types.ObjectId,
  existing?: AnyDoc,
): AnyDoc {
  const calculationType = promotionTypeFor(offer, existing);
  const fallbackValues = valuesFor(offer, calculationType);
  const currentValues = existing?.propertyValues instanceof Map
    ? Object.fromEntries(existing.propertyValues)
    : (existing?.propertyValues ?? {});
  const propertyValues = { ...fallbackValues, ...currentValues };
  const conditions = offer.conditions ?? {};
  const startDate = existing?.startDate ?? conditions.startDate ?? offer.createdAt ?? new Date();
  const endDate = existing?.endDate ?? conditions.endDate ?? startDate;
  const properties = existing?.promotionType?.properties?.length
    ? existing.promotionType.properties
    : (CALC_FIELDS[calculationType] ?? []).map((field, sortOrder) => ({
        code: field.code,
        name: field.name,
        type: field.type,
        isRequired: field.isRequired ?? false,
        isMultiple: field.type === "multi-select",
        options: field.options ?? [],
        defaultValue: field.defaultValue,
        validation: field.validation,
        sortOrder,
      }));
  const legacyMinimum = Number(conditions.minPurchaseAmount) || 0;
  const existingMinimum = Number(existing?.customerEligibility?.minOrderAmount) || 0;

  const document: AnyDoc = {
    ...(existing ?? {}),
    _id: promotionId,
    name: existing?.name ?? offer.name,
    displayLabel: existing?.displayLabel ?? offer.name ?? null,
    description: existing?.description ?? offer.description ?? null,
    promotionType: {
      name: existing?.promotionType?.name ?? offer.name,
      code: existing?.promotionType?.code ?? calculationType,
      description: existing?.promotionType?.description ?? offer.description ?? null,
      calculationType,
      properties,
      isActive: existing?.promotionType?.isActive ?? offer.isActive !== false,
      icon: existing?.promotionType?.icon ?? null,
    },
    propertyValues,
    scope: migratedScope(offer, existing),
    startDate,
    endDate,
    isActive: existing?.isActive ?? offer.isActive !== false,
    priority: existing?.priority ?? 0,
    customerEligibility: {
      allCustomers: existing?.customerEligibility?.allCustomers ?? true,
      customerGroupIds: existing?.customerEligibility?.customerGroupIds ?? [],
      minOrderAmount: Math.max(existingMinimum, legacyMinimum),
    },
    usageLimits: {
      totalUses: existing?.usageLimits?.totalUses ?? null,
      perCustomer: existing?.usageLimits?.perCustomer ?? null,
      perOrder: existing?.usageLimits?.perOrder ?? 1,
    },
    stackable: existing?.stackable ?? false,
    exclusiveWith: existing?.exclusiveWith ?? [],
    createdBy: existing?.createdBy ?? null,
    updatedBy: existing?.updatedBy ?? null,
    createdAt: existing?.createdAt ?? offer.createdAt ?? new Date(),
    updatedAt: new Date(),
  } as AnyDoc;
  if (!existing?.storeId) delete document.storeId;
  return document;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  await connection();
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB connection is not available");

  const offersCollection = db.collection<AnyDoc>("offers");
  const promotionsCollection = db.collection<AnyDoc>("promotions");
  const productsCollection = db.collection<AnyDoc>("products");
  const [offers, promotions, products] = await Promise.all([
    offersCollection.find({}).toArray(),
    promotionsCollection.find({}).toArray(),
    productsCollection.find({ offerIds: { $exists: true } }).project({ _id: 1, offerIds: 1, promotionIds: 1 }).toArray(),
  ]);

  const promotionsByOffer = new Map<string, AnyDoc[]>();
  for (const promotion of promotions) {
    if (!promotion.offerId) continue;
    const key = id(promotion.offerId);
    promotionsByOffer.set(key, [...(promotionsByOffer.get(key) ?? []), promotion]);
  }
  const occupied = new Set(promotions.map((promotion) => id(promotion._id)));
  const plans = new Map<string, { ids: mongoose.Types.ObjectId[]; docs: AnyDoc[] }>();
  const unresolved: string[] = [];

  for (const offer of offers) {
    const offerId = id(offer._id);
    const linked = promotionsByOffer.get(offerId) ?? [];
    const recordedIds = (offer.migratedPromotionIds ?? []).map((value: any) => new mongoose.Types.ObjectId(id(value)));
    const targetIds = [...new Map(
      [...recordedIds, ...linked.map((promotion) => promotion._id)].map((value) => [id(value), value]),
    ).values()];
    if (targetIds.length === 0) {
      const target = !occupied.has(offerId)
        ? new mongoose.Types.ObjectId(offerId)
        : deterministicObjectId(offerId, occupied);
      occupied.add(id(target));
      targetIds.push(target);
    }
    const docs = targetIds.map((targetId) => {
      const existing = promotions.find((promotion) => id(promotion._id) === id(targetId));
      return promotionDocument(offer, targetId, existing);
    });
    plans.set(offerId, { ids: targetIds, docs });
  }

  const promotionIds = new Set(promotions.map((promotion) => id(promotion._id)));
  for (const promotion of promotions) {
    if (promotion.offerId && !plans.has(id(promotion.offerId))) {
      // A broken legacy pointer can be cleared safely because the Promotion
      // already contains its own pricing, scope, and date data.
      continue;
    }
  }

  const productPlans: Array<{ _id: mongoose.Types.ObjectId; promotionIds: mongoose.Types.ObjectId[]; unresolved: string[] }> = [];
  const productTargetsByPromotion = new Map<string, Set<string>>();
  for (const product of products) {
    const next = new Map<string, mongoose.Types.ObjectId>(
      (product.promotionIds ?? []).map((value: any) => [id(value), new mongoose.Types.ObjectId(id(value))]),
    );
    const productUnresolved: string[] = [];
    for (const oldId of product.offerIds ?? []) {
      const key = id(oldId);
      const plan = plans.get(key);
      if (plan) {
        for (const targetId of plan.ids) {
          next.set(id(targetId), targetId);
          const productIds = productTargetsByPromotion.get(id(targetId)) ?? new Set<string>();
          productIds.add(id(product._id));
          productTargetsByPromotion.set(id(targetId), productIds);
        }
      } else if (promotionIds.has(key)) {
        next.set(key, new mongoose.Types.ObjectId(key));
        const productIds = productTargetsByPromotion.get(key) ?? new Set<string>();
        productIds.add(id(product._id));
        productTargetsByPromotion.set(key, productIds);
      } else {
        productUnresolved.push(key);
        unresolved.push(`product ${id(product._id)} -> offer ${key}`);
      }
    }
    productPlans.push({ _id: product._id, promotionIds: [...next.values()], unresolved: productUnresolved });
  }

  for (const plan of plans.values()) {
    for (const document of plan.docs) {
      const productTargets = productTargetsByPromotion.get(id(document._id));
      if (!productTargets?.size) continue;
      const current = document.scope ?? {};
      document.scope = {
        appliesTo: "selected",
        match: current.match === "any" ? "any" : "all",
        rules: current.rules ?? [],
        productIds: ids([...(current.productIds ?? []), ...productTargets]),
        categoryIds: ids(current.categoryIds),
        brandIds: ids(current.brandIds),
        collectionIds: ids(current.collectionIds),
        excludeProductIds: ids(current.excludeProductIds),
      };
    }
  }

  const unmappedPromotionRefs = promotions
    .filter((promotion) => promotion.offerId && !plans.has(id(promotion.offerId)))
    .map((promotion) => `promotion ${id(promotion._id)} -> missing offer ${id(promotion.offerId)}`);
  unresolved.push(...unmappedPromotionRefs);

  const promotionCount = [...plans.values()].reduce((sum, plan) => sum + plan.docs.length, 0);
  const productCount = productPlans.length;
  console.log(`Legacy Offers: ${offers.length}; canonical Promotions to upsert: ${promotionCount}.`);
  console.log(`Products with legacy offer references: ${products.length}; products to reconcile: ${productCount}.`);
  console.log(`Promotion IDs referenced by order history and usage records are preserved.`);
  console.log(`The legacy offers collection will remain as a read-only archive.`);
  if (unresolved.length) {
    console.error(`Unresolved references (${unresolved.length}):`);
    for (const entry of unresolved.slice(0, 50)) console.error(`  ${entry}`);
    if (unresolved.length > 50) console.error(`  ... and ${unresolved.length - 50} more`);
    throw new Error("Migration stopped before changing data because some legacy references could not be mapped.");
  }
  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write the migration.");
    await mongoose.disconnect();
    return;
  }

  // Record mappings first, so a retry after an interrupted run uses the same IDs.
  if (offers.length) {
    await offersCollection.bulkWrite(offers.map((offer) => ({
      updateOne: {
        filter: { _id: offer._id },
        update: { $set: { migratedPromotionIds: plans.get(id(offer._id))?.ids ?? [] } },
      },
    })), { ordered: true });
  }

  const promotionWrites: any[] = [...plans.values()].flatMap((plan) => plan.docs.map((doc) => ({
    updateOne: {
      filter: { _id: doc._id },
      update: {
        // MongoDB does not permit _id in $set, even when its value is unchanged.
        $set: Object.fromEntries(
          Object.entries(doc).filter(([key]) => key !== "_id" && key !== "offerId"),
        ),
        $unset: { offerId: "" },
      },
      upsert: true,
    },
  })));
  promotionWrites.push(...unmappedPromotionRefs.map((entry) => {
    const promotionId = entry.match(/^promotion ([a-f\d]{24})/i)?.[1];
    return {
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(promotionId!) },
        update: { $unset: { offerId: "" } },
      },
    };
  }));
  if (promotionWrites.length) await promotionsCollection.bulkWrite(promotionWrites, { ordered: true });

  const productWrites = productPlans.map((plan) => ({
    updateOne: {
      filter: { _id: plan._id },
      update: {
        $set: { promotionIds: plan.promotionIds },
        $unset: { offerIds: "" },
      },
    },
  }));
  if (productWrites.length) await productsCollection.bulkWrite(productWrites, { ordered: true });

  // Keep reverse product references in sync with canonical explicit scope
  // targets, including promotions that were already in the Promotion model.
  const promotionDocsById = new Map(promotions.map((promotion) => [id(promotion._id), promotion]));
  for (const plan of plans.values()) {
    for (const document of plan.docs) promotionDocsById.set(id(document._id), document);
  }
  const promotionProductLinks = [...promotionDocsById.values()].flatMap((promotion) =>
    (promotion.scope?.productIds ?? []).map((productId: any) => ({
      updateOne: {
        filter: { _id: new mongoose.Types.ObjectId(id(productId)) },
        update: { $addToSet: { promotionIds: promotion._id } },
      },
    })),
  );
  if (promotionProductLinks.length) {
    await productsCollection.bulkWrite(promotionProductLinks, { ordered: false });
  }

  console.log(`Migrated ${offers.length} Offer record(s) and reconciled ${productWrites.length + promotionProductLinks.length} product reference(s).`);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
