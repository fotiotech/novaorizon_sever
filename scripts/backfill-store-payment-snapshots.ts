import { connection } from "../config/db.js";
import Order from "../models/Order.js";

const apply = process.argv.includes("--apply");
const codMethod = (value: unknown) =>
  String(value ?? "").toLowerCase().replace(/[^a-z]/g, "") === "cashondelivery";
const paymentStatuses = new Set([
  "pending",
  "cod_pending",
  "partially_paid",
  "paid",
  "failed",
  "cancelled",
  "refunded",
]);

try {
  await connection();
  const orders: any[] = await Order.find({ "sellerFulfillments.0": { $exists: true } }).lean();
  const changes: Array<{ order: any; groups: any[] }> = [];
  const counts = { orders: 0, groups: 0, cod: 0, online: 0, readOnly: 0 };

  for (const order of orders) {
    let changed = false;
    const groups = (order.sellerFulfillments ?? []).map((source: any) => {
      if (source.payment) return source;
      changed = true;
      const method = String(order.paymentMethod ?? "");
      const isCod = codMethod(method);
      const readOnly = source.legacyReadOnly === true;
      let status = String(order.paymentStatus ?? "pending");
      if (isCod) {
        status = source.status === "cancelled"
          ? "cancelled"
          : source.codStatus === "collected"
            ? "paid"
            : "cod_pending";
      } else if (!paymentStatuses.has(status)) {
        status = "pending";
      }
      const lineAmount = (source.itemIndexes ?? []).reduce((sum: number, index: number) => {
        const item = order.products?.[index];
        return sum + (Number(item?.price) || 0) * (Number(item?.quantity) || 0);
      }, 0);
      const amount = isCod
        ? Math.max(0, Number(source.codAmount) || 0)
        : Math.max(0, Number(source.subtotal) || lineAmount) + Math.max(0, Number(source.deliveryFee) || 0);
      if (isCod) counts.cod += 1;
      else counts.online += 1;
      if (readOnly) counts.readOnly += 1;
      counts.groups += 1;
      return {
        ...source,
        payment: {
          method,
          status,
          amount,
          currency: "XAF",
          provider: isCod ? null : order.paymentGateway ?? null,
          providerReference: isCod ? null : order.paymentReference ?? order.transaction_id ?? null,
          paidAt: status === "paid" ? order.paidAt ?? null : null,
          // Existing transactions are historical. Only new, non-COD order allocations can be paid out.
          payout: { status: isCod || readOnly ? "not_applicable" : "not_configured", payoutId: null },
        },
      };
    });
    if (changed) changes.push({ order, groups });
  }

  if (apply) {
    for (const { order, groups } of changes) {
      await Order.collection.updateOne(
        { _id: order._id },
        { $set: { sellerFulfillments: groups } },
      );
      counts.orders += 1;
    }
  } else {
    counts.orders = changes.length;
  }

  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", ...counts }, null, 2));
} finally {
  await (await import("mongoose")).default.disconnect();
}
