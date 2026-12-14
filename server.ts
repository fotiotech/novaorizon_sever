import { loadSecretsIntoEnv } from "./config/secrets.js";

// Secrets must be merged before app/env modules read process.env.
await loadSecretsIntoEnv();

const { default: app } = await import("./app.js");
const { env } = await import("./config/env.js");
const { expireUnconfirmedSellerFulfillments } = await import("./utils/seller-fulfillment.js");
const { runScheduledSellerPayoutBatches } = await import("./utils/seller-payout-batches.js");
const { expireStaleReservations } = await import("./utils/reservation-expiry.js");

/**
 * Production entrypoint.
 *
 * `app.ts` only builds the Express application; `dev.ts` runs it through
 * `tsx watch`. This module is what `node dist/server.js` starts, and it is also
 * what a plain Node host (Railway, Render, Docker, a VM) should run.
 */
const port = env.port;

const server = app.listen(port, () => {
  console.log(`[${env.nodeEnv}] listening on :${port}${env.apiPrefix}`);
});

let expiringSellerOrders = false;
const expireSellerOrders = async () => {
  if (expiringSellerOrders) return;
  expiringSellerOrders = true;
  try {
    await expireUnconfirmedSellerFulfillments();
  } catch (error) {
    console.error("[seller-fulfillment] confirmation expiry failed:", error);
  } finally {
    expiringSellerOrders = false;
  }
};
void expireSellerOrders();
const sellerExpiryTimer = setInterval(() => void expireSellerOrders(), 5 * 60 * 1000);
sellerExpiryTimer.unref();

let runningSellerPayoutBatch = false;
const runSellerPayoutBatchSchedule = async () => {
  if (runningSellerPayoutBatch) return;
  runningSellerPayoutBatch = true;
  try {
    await runScheduledSellerPayoutBatches();
  } catch (error) {
    console.error("[seller-payout-batch] schedule failed:", error);
  } finally {
    runningSellerPayoutBatch = false;
  }
};
void runSellerPayoutBatchSchedule();
const sellerPayoutBatchTimer = setInterval(() => void runSellerPayoutBatchSchedule(), 5 * 60 * 1000);
sellerPayoutBatchTimer.unref();

// Release stock reservations for unpaid online orders (default window: 120 min).
let expiringReservations = false;
const expireReservations = async () => {
  if (expiringReservations) return;
  expiringReservations = true;
  try {
    const cancelled = await expireStaleReservations();
    if (cancelled > 0) {
      console.log(`[reservation-expiry] cancelled ${cancelled} stale unpaid order(s)`);
    }
  } catch (error) {
    console.error("[reservation-expiry] schedule failed:", error);
  } finally {
    expiringReservations = false;
  }
};
void expireReservations();
const reservationExpiryTimer = setInterval(
  () => void expireReservations(),
  10 * 60 * 1000,
);
reservationExpiryTimer.unref();

// Graceful shutdown so deploys/restarts don't drop in-flight requests.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[${env.nodeEnv}] ${signal} received, closing server`);
    clearInterval(sellerExpiryTimer);
    clearInterval(sellerPayoutBatchTimer);
    clearInterval(reservationExpiryTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
