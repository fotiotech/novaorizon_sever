import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Seller from "../models/Seller.js";
import User from "../models/User.js";

const [storeId, expectedCurrentOwnerId, targetAdminId, ...options] = process.argv.slice(2);
const apply = options.includes("--apply");

for (const [label, value] of [
  ["storeId", storeId],
  ["expectedCurrentOwnerId", expectedCurrentOwnerId],
  ["targetAdminId", targetAdminId],
] as const) {
  if (!mongoose.Types.ObjectId.isValid(value ?? "")) {
    throw new Error(`Usage: pnpm exec tsx scripts/transfer-seller-store-to-admin.ts <storeId> <expectedCurrentOwnerId> <targetAdminId> [--apply] (invalid ${label})`);
  }
}

try {
  await connection();
  const [store, targetAdmin] = await Promise.all([
    Seller.findById(storeId),
    User.findById(targetAdminId).select("_id role"),
  ]);
  if (!store) throw new Error("Store not found; ownership was not changed.");
  if (String(store.ownerUserId) !== expectedCurrentOwnerId) {
    throw new Error(`Store owner changed since audit (current ${String(store.ownerUserId)}); refusing transfer.`);
  }
  if (targetAdmin?.role !== "admin") {
    throw new Error("Target account is not an admin; ownership was not changed.");
  }

  const previousOwnerId = String(store.ownerUserId);
  if (previousOwnerId === targetAdminId) {
    console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", storeId, ownerId: targetAdminId, result: "already owned by target admin" }, null, 2));
  } else if (!apply) {
    console.log(JSON.stringify({ mode: "read-only-dry-run", storeId, currentOwnerId: previousOwnerId, targetAdminId, status: store.status, result: "ready to transfer ownership; store-linked listings and orders remain on the same store ID" }, null, 2));
  } else {
    store.ownerHistory = store.ownerHistory ?? [];
    store.ownerHistory.push({
      fromUserId: store.ownerUserId,
      toUserId: targetAdmin._id,
      changedBy: targetAdmin._id,
      at: new Date(),
    });
    store.ownerUserId = targetAdmin._id;
    await store.save();
    const verified = await Seller.findById(storeId).select("ownerUserId status").lean();
    if (!verified || String(verified.ownerUserId) !== targetAdminId) {
      throw new Error("Post-transfer verification failed.");
    }
    console.log(JSON.stringify({ mode: "applied", storeId, ownerId: String(verified.ownerUserId), status: verified.status, result: "ownership transferred; store data IDs unchanged" }, null, 2));
  }
} finally {
  await mongoose.disconnect();
}
