# Server (Express API)

## Local development

```powershell
pnpm dev            # tsx watch dev.ts  → http://localhost:3000/api
```

## Local *production* build (same thing Vercel runs)

The production build compiles to `dist/` and the compiled entry listens on
`PORT`:

```powershell
pnpm build           # tsc -p tsconfig.build.json  → dist/
pnpm start           # node dist/server.js          (NODE_ENV=production)

# one-shot: compile + boot + hit GET /api/health, then exit 0/1
pnpm test:build
```

`tsconfig.build.json` mirrors the production type environment (it includes the
`DOM` lib, which is what Vercel's TypeScript check uses). That parity is what
caught the `Response` shadowing bug: importing Express's `Response` into a
module that also calls `fetch()` made `fetch`'s return type resolve to the
Express response in the production build, so `.ok`/.json()` failed to type
check there while passing locally.

> If `pnpm` is unavailable, use the compiler directly:
> `node node_modules/typescript/bin/tsc -p tsconfig.build.json`
> then `node dist/server.js`.

## Environment variables

`config/env.ts` throws at boot when a required variable is missing
(`MONGODB_URI`, `JWT_SECRET`, `COOKIE_SECRET`, …). Locally they come from
`.env` / `.env.local`; on Vercel set them in **Project → Settings →
Environment Variables** for Production *and* Preview.

## Payments — Monetbil only (COD removed, 2026-12-29)

**Mobile money through Monetbil is the only payment method for new orders** in
the web storefront, the customer mobile app and the seller/admin apps. Cash on
delivery (COD) has been removed from checkout, payment settings and new-order
APIs. Legacy COD orders remain readable and operable (collection/refund records,
seller COD fulfillment and legacy order views) — no new COD order can be created.

Checkout flow:

1. `POST /api/checkout/orders` accepts only `paymentMethod: "MobileMoney"`
   (guest, signed-in and seller-marketplace carts). COD/PayPal/CreditCard are
   rejected with `Unsupported payment method.`
2. `POST /api/checkout/orders/:orderNumber/pay` creates a Monetbil widget link
   for `CM_ORANGEMONEY`, `CM_MTNMOBILEMONEY` or `CM_EUMM`.
3. Monetbil calls the notify URL; the web storefront proxy
   (`<frontend>/api/payments/monetbil`) forwards to
   `POST /api/monetbil/notify`. The server verifies the transaction with
   Monetbil before marking the order paid (`markOrderPaid`), pays seller
   fulfillments' online allocations in the same update and writes the income
   ledger row.
4. Seller-marketplace orders can now be prepaid with Mobile Money. Once paid,
   sellers accept/prepare/deliver them; delivered online allocations become
   eligible for the weekly Monetbil payout batch.

Required/optional server env:

```env
MONETBIL_ENABLED=true              # default true; false disables collection
MONETBIL_SERVICE_KEY=...            # required for collection (widget key)
MONETBIL_NOTIFY_TOKEN=...           # optional shared token appended to notify_url and checked by the webhook
MONETBIL_NOTIFY_URL=...             # optional override; default <FRONTEND_URL>/api/payments/monetbil
MONETBIL_SECRET=...                 # payout secret fallback (only needed for disbursements)
```

`GET /api/payment-settings` (admin) returns `monetbilReady`,
`monetbilPayoutReady` and `monetbilOperators`. The admin/seller apps display
these readiness values. Payment settings no longer contain a `cashOnDelivery`
section; `defaultMethod` is normalised from legacy `cash_on_delivery` to
`mobile_money`, and mobile money is always enabled at checkout (Monetbil is
configured by server env, not by the legacy provider cards). Payouts remain
opt-in behind `MONETBIL_DISBURSEMENTS_ENABLED` and payout credentials below.

**Live smoke test still required:** a real Mobile Money payment with production
credentials, checking the notify URL registration, payment link host and
settlement before enabling payouts. Unit tests cover payment policy; builds
cover type safety; no real charge was made during this change.

## Deploying to Vercel

`vercel.json` builds the serverless entrypoint `api/index.ts` (which exports
the Express app) and rewrites every request to it:

```json
{
  "builds": [{ "src": "api/index.ts", "use": "@vercel/node" }],
  "routes": [{ "src": "/(.*)", "dest": "api/index.ts" }]
}
```

The deployment root must be this `server/` directory (package.json +
vercel.json + api/ live here). The project is already linked via `.vercel/`.

## Endpoints

`GET /api/health` is the liveness probe used by `test:build` and by hosts.

## Marketplace seller operations

Seller stores activate after the required store setup validates. Admins can
suspend or reactivate a store from the Seller stores area; every change needs
a reason and is recorded in the store's status history. A suspended store's
offers are hidden and it cannot accept new listings or orders, while existing
fulfillments remain available to the seller and admins.

One account can own multiple stores. The admin portal and admin app use the
single `POST /api/auth/signup` endpoint to create a seller account and its
initial draft store; signup role is inferred from the
`x-auth-audience: admin` header. The storefront uses the same endpoint with
`x-auth-audience: client` to create customer accounts. Sellers complete store
details after signup; a store becomes active after its details are complete
and the account email is verified. Before enabling multi-store creation on an
existing database, remove the legacy unique owner index once:

```powershell
pnpm migrate:seller-multistore
```

Legacy COD seller fulfillments default to a 24-hour confirmation window. Set
`SELLER_CONFIRMATION_TIMEOUT_HOURS` to a value from 1 to 168 to change it. The
long-running `server/server.ts` process expires overdue confirmations every
five minutes, cancels the affected seller portion, and releases its reserved
stock. New orders are prepaid online, so this timeout only applies to legacy COD
fulfillments.

Each seller fulfillment also stores that store's payment method, allocated
amount, provider reference, payment status, and payout state. Online payments
are marked paid for each store by `markOrderPaid` once Monetbil confirms the
order payment. Legacy COD collection updates the store's payment record
directly and is not included in platform Monetbil withdrawals. Store owners can save the destination beneficiary name,
Cameroon Mobile Money number, and operator under **Seller tools → Payout
settings**. Legacy order payments are backfilled as history and are not
eligible for a second payout.

Monetbil disbursements are grouped into one scheduled batch per store each
Monday at 09:00 Africa/Douala. Only paid online allocations are eligible, and
each order is held through the existing 15-business-day return window. The
allocation amount includes that store's delivery fee. Legacy COD orders were
paid directly to the store and are never included in platform withdrawals.
Disbursements are off by default. Enable them only
after Monetbil confirms your service is approved for withdrawals and the
marketplace flow is acceptable:

```env
MONETBIL_DISBURSEMENTS_ENABLED=true
MONETBIL_PAYOUT_SERVICE_KEY=...
MONETBIL_PAYOUT_SERVICE_SECRET=...
MONETBIL_PAYOUT_NOTIFICATION_URL=https://api.novaorizon.com/api/monetbil/payout-notify
MONETBIL_PAYOUT_NOTIFY_TOKEN=...
```

Payout-specific credentials override the existing Monetbil service
credentials. The endpoint falls back to `MONETBIL_SERVICE_KEY` and
`MONETBIL_SECRET` when the payout-specific values are empty, after Monetbil
confirms that service is enabled for withdrawals. The callback URL/token are
optional; without them queued transfers stay in `processing` until reconciled. A network timeout becomes `unknown` and blocks another
attempt because Monetbil may already have accepted the withdrawal. Never retry
an `unknown` batch until its status is checked in Monetbil. Failed allocations
can be retried in the next weekly batch. The public Monetbil payout reference
is sandbox documentation and does not establish marketplace split settlement
or seller submerchant onboarding.

Return approval only authorizes the customer to return the goods. For legacy
COD orders, each store must confirm receipt and verify its returned items before
its COD refund is due, then separately records when it has paid that refund.
Online refunds are processed through the platform/Monetbil refund flow (not yet
automated server-side). Items are restocked after verification. A multi-store
order is marked refunded only after every active store confirms its refund.

## Legacy catalog and order migration

The migration script runs in read-only dry-run mode unless `--apply` is
provided. Use `--include-legacy-orders` to move the remaining active product
stock into the seller's listings, attach legacy order lines to the store, and
reserve stock for open orders. Orders whose old product record no longer
exists are retained with the order and marked as having untracked legacy stock.
Seller orders paid online with Mobile Money enter the seller fulfillment flow
once payment is confirmed, as do legacy COD orders (which record cash collection
on delivery). Legacy orders whose payment is managed by Novaorizon remain
visible as read-only history.

To attach per-store payment snapshots to existing seller fulfillment groups,
preview then apply:

```powershell
pnpm exec tsx scripts/backfill-store-payment-snapshots.ts
pnpm exec tsx scripts/backfill-store-payment-snapshots.ts --apply
```

```powershell
pnpm exec tsx scripts/migrate-legacy-catalog-to-seller.ts <storeId> <adminUserId> --include-legacy-orders
pnpm exec tsx scripts/migrate-legacy-catalog-to-seller.ts <storeId> <adminUserId> --include-legacy-orders --apply
pnpm exec tsx scripts/audit-seller-catalog-migration.ts <storeId> <adminUserId>
```
