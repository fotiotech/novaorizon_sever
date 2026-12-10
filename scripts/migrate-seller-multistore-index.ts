import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Store from "../models/Store.js";

await connection();

try {
  const indexes = await Store.collection.indexes();
  const legacyUniqueOwnerIndex = indexes.find((index) =>
    index.unique === true &&
    Object.keys(index.key ?? {}).length === 1 &&
    index.key?.ownerUserId === 1,
  );

  if (legacyUniqueOwnerIndex?.name) {
    await Store.collection.dropIndex(legacyUniqueOwnerIndex.name);
    console.log(`Dropped legacy unique index ${legacyUniqueOwnerIndex.name}.`);
  }

  await Store.collection.createIndex({ ownerUserId: 1 }, { name: "ownerUserId_1" });
  console.log("Seller owners can now have multiple stores.");
} finally {
  await mongoose.disconnect();
}
