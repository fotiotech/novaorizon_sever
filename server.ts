import { loadSecretsIntoEnv } from "./config/secrets.js";

// Secrets must be merged before app/env modules read process.env.
await loadSecretsIntoEnv();

const { default: app } = await import("./app.js");
const { env } = await import("./config/env.js");
const { expireUnconfirmedSellerFulfillments } = await import("./utils/seller-fulfillment.js");
const { runScheduledSellerPayoutBatches } = await import("./utils/seller-payout-batches.js");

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

// Graceful shutdown so deploys/restarts don't drop in-flight requests.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[${env.nodeEnv}] ${signal} received, closing server`);
    clearInterval(sellerExpiryTimer);
    clearInterval(sellerPayoutBatchTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
