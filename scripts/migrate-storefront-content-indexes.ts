import mongoose from "mongoose";
import { connection } from "../config/db.js";
import Collection from "../models/Collection.js";

await connection();

try {
  let indexes = await Collection.collection.indexes();
  const legacyUnique = indexes.find((index) =>
    index.unique === true &&
    Object.keys(index.key ?? {}).length === 2 &&
    index.key?.targetType === 1 &&
    index.key?.name === 1,
  );
  if (legacyUnique?.name) {
    await Collection.collection.dropIndex(legacyUnique.name);
    console.log(`Dropped legacy global collection index ${legacyUnique.name}.`);
    indexes = indexes.filter((index) => index.name !== legacyUnique.name);
  }

  const ensureIndex = async (
    key: Record<string, 1>,
    options: { unique: true; partialFilterExpression: Record<string, unknown>; name: string },
  ) => {
    const equivalent = indexes.find((index) =>
      index.unique === options.unique &&
      JSON.stringify(index.key) === JSON.stringify(key) &&
      JSON.stringify(index.partialFilterExpression) === JSON.stringify(options.partialFilterExpression),
    );
    if (equivalent) return;

    const namedConflict = indexes.find((index) => index.name === options.name);
    if (namedConflict?.name) {
      await Collection.collection.dropIndex(namedConflict.name);
      indexes = indexes.filter((index) => index.name !== namedConflict.name);
    }

    await Collection.collection.createIndex(key, options);
    indexes = [...indexes, { key, ...options } as any];
  };

  await ensureIndex(
    { targetType: 1, name: 1, storeId: 1 },
    {
      unique: true,
      partialFilterExpression: { storeId: null },
      name: "global_targetType_name_unique",
    },
  );
  await ensureIndex(
    { storeId: 1, targetType: 1, name: 1 },
    {
      unique: true,
      partialFilterExpression: { storeId: { $type: "objectId" } },
      name: "store_targetType_name_unique",
    },
  );
  console.log("Global and per-store collection names are now independently unique.");
} finally {
  await mongoose.disconnect();
}
