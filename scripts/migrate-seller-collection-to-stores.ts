import mongoose from "mongoose";
import { connection } from "../config/db.js";

const sourceName = "sellers";
const targetName = "stores";
const knownAdminStoreId = new mongoose.Types.ObjectId(
  "6b193a199b22e4c87d19a791",
);
const knownAdminOwnerId = "6ab1ec5db16c5de1498ec320";
const apply = process.argv.includes("--apply");

await connection();

try {
  const db = mongoose.connection.db;
  if (!db) throw new Error("MongoDB database connection is unavailable.");

  const collectionNames = new Set(
    (await db.listCollections().toArray()).map((collection) => collection.name),
  );
  const sourceExists = collectionNames.has(sourceName);
  const targetExists = collectionNames.has(targetName);

  if (!sourceExists && targetExists) {
    const target = db.collection(targetName);
    const adminStore = await target.findOne(
      { _id: knownAdminStoreId },
      { projection: { ownerUserId: 1 } },
    );
    if (String(adminStore?.ownerUserId) !== knownAdminOwnerId) {
      throw new Error(
        `The expected admin-owned store was not verified in '${targetName}'.`,
      );
    }
    console.log(
      `Migration already complete: '${targetName}' contains ${await target.countDocuments()} stores and the specified admin-owned store.`,
    );
  } else if (!sourceExists) {
    throw new Error(`Source collection '${sourceName}' does not exist.`);
  } else {
    const source = db.collection(sourceName);
    const sourceCount = await source.countDocuments();
    const target = targetExists ? db.collection(targetName) : null;
    const targetCount = target ? await target.countDocuments() : 0;

    if (target && targetCount > 0) {
      throw new Error(
        `Destination collection '${targetName}' contains ${targetCount} documents. No data was changed; inspect overlapping IDs before merging.`,
      );
    }

    const adminStore = await source.findOne(
      { _id: knownAdminStoreId },
      { projection: { ownerUserId: 1 } },
    );

    if (!adminStore) {
      throw new Error(
        `Expected admin-owned store ${knownAdminStoreId.toHexString()} was not found in '${sourceName}'.`,
      );
    }
    if (String(adminStore.ownerUserId) !== knownAdminOwnerId) {
      throw new Error(
        `Store ${knownAdminStoreId.toHexString()} has a different owner than expected. No data was changed.`,
      );
    }

    if (!apply) {
      console.log(
        `Preflight passed: '${sourceName}' has ${sourceCount} stores, '${targetName}' ${target ? "exists but is empty" : "is absent"}, and the specified admin-owned store matches. Run again with --apply to rename the collection.`,
      );
    } else {
      if (target) {
        const targetInfo = await db.listCollections({ name: targetName }).next();
        if (
          !targetInfo ||
          targetInfo.type !== "collection"
        ) {
          throw new Error(
            `Destination '${targetName}' is not a plain collection. No data was changed.`,
          );
        }
        const targetOptions = "options" in targetInfo
          ? targetInfo.options
          : undefined;
        if (targetOptions?.capped || targetOptions?.timeseries) {
          throw new Error(
            `Destination '${targetName}' has special collection options. No data was changed.`,
          );
        }

        // Drop only after a fresh empty check. A concurrent write after this
        // check makes the rename fail because dropTarget remains false.
        if ((await target.countDocuments()) !== 0) {
          throw new Error(
            `Destination collection '${targetName}' received documents during preflight. No data was changed.`,
          );
        }
        await target.drop();
      }

      // MongoDB renames the namespace atomically and retains source IDs/indexes.
      await source.rename(targetName, { dropTarget: false });

      const renamedCount = await db.collection(targetName).countDocuments();
      const sourceStillExists = new Set(
        (await db.listCollections().toArray()).map((collection) => collection.name),
      ).has(sourceName);
      const renamedAdminStore = await db.collection(targetName).findOne(
        { _id: knownAdminStoreId },
        { projection: { ownerUserId: 1 } },
      );

      if (
        renamedCount !== sourceCount ||
        sourceStillExists ||
        String(renamedAdminStore?.ownerUserId) !== knownAdminOwnerId
      ) {
        throw new Error(
          "Post-rename verification failed. Stop the server rollout and inspect both collections before proceeding.",
        );
      }
      console.log(
        `Renamed '${sourceName}' to '${targetName}' and verified all ${renamedCount} store documents, including ${knownAdminStoreId.toHexString()}.`,
      );
    }
  }
} finally {
  await mongoose.disconnect();
}
