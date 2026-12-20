/**
 * Backfill store shipping details into Carrier documents.
 *
 * Historically Store held flat shipping fields (deliveryRegions, deliveryFee,
 * deliveryRegions, freeDeliveryThreshold, deliveryInstructions). Storefronts
 * now read and calculate shipping from the store's Carrier records. This
 * idempotent script creates one default carrier for each store that has no
 * carriers yet, copying its legacy delivery terms. Stores that already have
 * carriers are untouched.
 *
 * Dry run: npm run migrate:store-shipping
 * Apply:   npm run migrate:store-shipping -- --apply
 */
import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Store from "../models/Store.js";
import Carrier from "../models/Carrier.js";

const DEFAULT_CARRIER_NAME = "Standard delivery";

async function main() {
  const apply = process.argv.includes("--apply");
  await connection();
  const stores: any[] = await Store.find({}).lean();
  let created = 0;
  let skipped = 0;
  for (const store of stores) {
    const existing = await Carrier.countDocuments({ storeId: store._id });
    const legacyRegions = Array.isArray(store.deliveryRegions)
      ? store.deliveryRegions.map((value: unknown) => String(value ?? "").trim()).filter(Boolean)
      : [];
    if (existing > 0 || legacyRegions.length === 0) {
      skipped += 1;
      continue;
    }
    const days = Math.max(1, Math.min(90, Number(store.estimatedDeliveryDays) || 3));
    const payload = {
      storeId: store._id,
      name: DEFAULT_CARRIER_NAME,
      contact: String(store.phone || store.businessName || "Store").trim(),
      email: String(store.email || "").trim().toLowerCase(),
      costWeight: 0,
      regionsServed: legacyRegions.map((region: string) => ({
        region,
        basePrice: Math.max(0, Number(store.deliveryFee) || 0),
        averageDeliveryTime: `${days} day${days === 1 ? "" : "s"}`,
      })),
      freeDeliveryThreshold:
        store.freeDeliveryThreshold == null
          ? null
          : Math.max(0, Number(store.freeDeliveryThreshold)),
      deliveryInstructions:
        String(store.deliveryInstructions ?? "").trim().slice(0, 1000) || null,
    };
    if (apply) {
      await Carrier.create(payload);
      created += 1;
      console.log(`created ${DEFAULT_CARRIER_NAME} for store ${store.businessName ?? store._id} (${legacyRegions.length} regions)`);
    } else {
      console.log(`[dry-run] would create ${DEFAULT_CARRIER_NAME} for store ${store.businessName ?? store._id} (${legacyRegions.length} regions)`);
      created += 1;
    }
  }
  console.log(`${apply ? "Applied" : "Dry run"}: ${created} store(s) ${apply ? "migrated" : "to migrate"}, ${skipped} skipped (already have carriers or no legacy regions).`);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error("Store shipping migration failed:", error);
  await mongoose.disconnect().catch(() => undefined);
  process.exitCode = 1;
});
