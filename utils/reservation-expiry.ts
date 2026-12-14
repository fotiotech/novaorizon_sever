import Order from "../models/Order.js";
import { connection } from "../config/db.js";
import { releaseOrderReservations } from "./inventory.js";

const DEFAULT_EXPIRY_MINUTES = 120;
const MAX_EXPIRY_MINUTES = 7 * 24 * 60;

/**
 * Reads `RESERVATION_EXPIRY_MINUTES` (default 120). Returns `null` when the job
 * is explicitly disabled with 0 or an invalid value.
 */
export function reservationExpiryMinutes(): number | null {
  const raw = process.env.RESERVATION_EXPIRY_MINUTES;
  if (raw === undefined || raw.trim() === "") return DEFAULT_EXPIRY_MINUTES;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return Math.min(Math.floor(minutes), MAX_EXPIRY_MINUTES);
}

/**
 * Cancels unpaid online orders whose stock reservation is older than the
 * configured window and releases the reserved inventory.
 *
 * COD/cash orders are never touched: their stock is only reserved until the
 * seller confirms delivery, which the seller-fulfillment expiry job handles.
 *
 * Returns the number of orders cancelled in this run.
 */
export async function expireStaleReservations(
  now: Date = new Date(),
): Promise<number> {
  const minutes = reservationExpiryMinutes();
  if (minutes === null) return 0;

  await connection();
  const cutoff = new Date(now.getTime() - minutes * 60 * 1000);

  // Online orders only: payment pending, nothing deducted yet and not already
  // in a terminal state.
  const candidates: any[] = await Order.find({
    paymentStatus: "pending",
    orderStatus: { $nin: ["cancelled", "shipped", "delivered", "returned"] },
    inventoryStatus: { $nin: ["deducted", "processing", "shortage"] },
    createdAt: { $lte: cutoff },
    paymentMethod: { $not: /(cod|cash)/i },
  })
    .select("_id orderNumber products inventoryDeducted")
    .limit(200)
    .lean();

  let cancelled = 0;

  for (const candidate of candidates) {
    const note = `Stock reservation expired after ${minutes} minutes without a completed payment.`;

    // Conditional claim: concurrent app instances can cancel only once.
    const claimed = await Order.findOneAndUpdate(
      {
        _id: candidate._id,
        paymentStatus: "pending",
        orderStatus: {
          $nin: ["cancelled", "shipped", "delivered", "returned"],
        },
        inventoryStatus: { $nin: ["deducted", "processing", "shortage"] },
      },
      {
        $set: {
          orderStatus: "cancelled",
          cancelledAt: now,
          cancellationReason: note,
          // An unpaid cancelled order must never stay payable.
          paymentStatus: "cancelled",
          shippingStatus: "pending",
        },
        $push: {
          statusHistory: { status: "cancelled", at: now, note },
        },
      },
      { new: true },
    );
    if (!claimed) continue;

    await releaseOrderReservations(candidate).catch((error) => {
      console.error(
        `[reservation-expiry] release failed for order ${candidate.orderNumber}:`,
        error,
      );
    });
    cancelled += 1;
  }

  return cancelled;
}
