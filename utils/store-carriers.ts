import mongoose from "mongoose";
import Carrier from "../models/Carrier.js";

/** Load all store carriers for the given store ids, grouped by store id. */
export async function loadStoreCarriersByStore(
  storeIds: Array<string | mongoose.Types.ObjectId>,
): Promise<Map<string, any[]>> {
  const ids = Array.from(
    new Set(
      storeIds
        .map((id) => String(id ?? ""))
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  ).map((id) => new mongoose.Types.ObjectId(id));
  const grouped = new Map<string, any[]>();
  if (ids.length === 0) return grouped;
  const rows: any[] = await Carrier.find({ storeId: { $in: ids } })
    .sort({ name: 1 })
    .lean();
  for (const row of rows) {
    const key = String(row.storeId ?? "");
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return grouped;
}
