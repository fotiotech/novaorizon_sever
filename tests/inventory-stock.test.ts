import test from "node:test";
import assert from "node:assert/strict";
import {
  buildInventoryItem,
  planInventoryUpdate,
  summarizeInventory,
  stockStatusFor,
  variantRowLabel,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/inventory-stock.ts";

const simpleProduct = {
  _id: "p-simple",
  name: "Simple product",
  sku: "SIMPLE-1",
  quantity: 10,
  lowStockThreshold: 5,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const variantProduct = {
  _id: "p-variant",
  name: "Variant product",
  sku: "VAR-1",
  quantity: 8,
  lowStockThreshold: 4,
  hasVariants: true,
  variantThemes: ["color", "size"],
  variants: [
    { variantId: "v1", sku: "RED-M", color: "Red", size: "M", quantity: 5, reserved: 2 },
    { variantId: "v2", sku: "BLUE-L", color: "Blue", size: "L", quantity: 3, reserved: 0 },
  ],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const simpleListing = {
  _id: "l-simple",
  sellerId: { _id: "s1", businessName: "Store One" },
  productId: "p-simple",
  quantity: 4,
  reserved: 1,
  isActive: true,
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const variantListing = {
  _id: "l-variant",
  sellerId: { _id: "s2", businessName: "Store Two" },
  productId: "p-variant",
  isActive: true,
  quantity: 0,
  reserved: 0,
  variants: [
    { variantId: "v1", quantity: 4, reserved: 1, isActive: true },
    { variantId: "v2", quantity: 2, reserved: 0, isActive: false },
  ],
  updatedAt: "2026-01-03T00:00:00.000Z",
};

test("inventory: stockStatusFor thresholds", () => {
  assert.equal(stockStatusFor(0, 5), "out_of_stock");
  assert.equal(stockStatusFor(5, 5), "low_stock");
  assert.equal(stockStatusFor(6, 5), "in_stock");
});

test("inventory: variant labels prefer themed values", () => {
  assert.equal(variantRowLabel(variantProduct, variantProduct.variants[0], 0), "color: Red · size: M");
  assert.equal(
    variantRowLabel({ variantThemes: [] }, { sku: "SKU-9" }, 0),
    "SKU-9",
  );
  assert.equal(variantRowLabel({ variantThemes: [] }, {}, 2), "Variant 3");
});

test("inventory: simple product combines platform and active offer stock", () => {
  const item = buildInventoryItem(simpleProduct, [simpleListing]);
  assert.equal(item.hasVariants, false);
  assert.equal(item.platformStock, 10);
  assert.equal(item.platformAvailable, 10);
  assert.equal(item.listingStock, 4);
  assert.equal(item.listingAvailable, 3);
  assert.equal(item.stockQuantity, 14);
  assert.equal(item.availableQuantity, 13);
  assert.equal(item.stockStatus, "in_stock");
  assert.equal(item.listingCount, 1);
  assert.equal(item.activeListingCount, 1);
  assert.equal(item.lastUpdated, "2026-01-02T00:00:00.000Z");
});

test("inventory: variant product reports per-variant and per-offer availability", () => {
  const item = buildInventoryItem(variantProduct, [variantListing]);
  assert.equal(item.hasVariants, true);
  assert.equal(item.platformStock, 8);
  assert.equal(item.platformAvailable, 6);
  assert.deepEqual(
    item.variants.map((variant) => ({
      id: variant.variantId,
      qty: variant.quantity,
      reserved: variant.reserved,
      available: variant.available,
      label: variant.label,
    })),
    [
      { id: "v1", qty: 5, reserved: 2, available: 3, label: "color: Red · size: M" },
      { id: "v2", qty: 3, reserved: 0, available: 3, label: "color: Blue · size: L" },
    ],
  );
  const listing = item.listings[0];
  assert.equal(listing.hasVariants, true);
  // Inactive variant (v2) is excluded from the offer aggregate.
  assert.equal(listing.quantity, 4);
  assert.equal(listing.reserved, 1);
  assert.equal(listing.available, 3);
  assert.equal(listing.variants[1].isActive, false);
  assert.equal(item.listingStock, 4);
  assert.equal(item.listingAvailable, 3);
  assert.equal(item.stockQuantity, 12);
  assert.equal(item.availableQuantity, 9);
  assert.equal(item.stockStatus, "in_stock");
});

test("inventory: inactive offers do not count toward sellable stock", () => {
  const item = buildInventoryItem(simpleProduct, [
    simpleListing,
    { ...simpleListing, _id: "l-off", isActive: false },
  ]);
  assert.equal(item.listingCount, 2);
  assert.equal(item.activeListingCount, 1);
  assert.equal(item.listingStock, 4);
  assert.equal(item.listingAvailable, 3);
  assert.equal(item.stockQuantity, 14);
  assert.equal(item.listings[1].available, 0);
});

test("inventory: status uses available units, not reserved on-hand", () => {
  const item = buildInventoryItem(
    { ...simpleProduct, quantity: 5, lowStockThreshold: 5 },
    [{ ...simpleListing, quantity: 0, reserved: 0 }],
  );
  assert.equal(item.stockQuantity, 5);
  assert.equal(item.availableQuantity, 5);
  assert.equal(item.stockStatus, "low_stock");
  const reservedItem = buildInventoryItem(
    { ...simpleProduct, quantity: 3, lowStockThreshold: 5 },
    [],
  );
  assert.equal(reservedItem.stockStatus, "low_stock");
  assert.equal(stockStatusFor(0, 5), "out_of_stock");
});

test("inventory: non-variant plan validates quantity and threshold", () => {
  const ok = planInventoryUpdate(simpleProduct, [simpleListing], {
    quantity: 20,
    lowStockThreshold: 3,
    listings: [{ listingId: "l-simple", quantity: 7 }],
  });
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.productQuantity, 20);
  assert.equal(ok.lowStockThreshold, 3);
  assert.deepEqual(ok.listingUpdates, [{ listingId: "l-simple", quantity: 7 }]);

  const bad = planInventoryUpdate(simpleProduct, [simpleListing], {
    quantity: -1,
    lowStockThreshold: "abc",
    variants: [{ variantId: "v1", quantity: 2 }],
    listings: [{ listingId: "l-simple", quantity: 0 }],
  });
  assert.ok(bad.errors.quantity);
  assert.ok(bad.errors.lowStockThreshold);
  assert.ok(bad.errors.variants);
  assert.ok(bad.errors.listings);
  assert.equal(bad.productQuantity, undefined);
});

test("inventory: variant plan requires per-variant quantities and protects reserved units", () => {
  const rootRejected = planInventoryUpdate(variantProduct, [variantListing], {
    quantity: 8,
  });
  assert.ok(rootRejected.errors.quantity);

  const ok = planInventoryUpdate(variantProduct, [variantListing], {
    variants: [
      { variantId: "v1", quantity: 9 },
      { variantId: "v2", quantity: 1 },
    ],
    listings: [
      {
        listingId: "l-variant",
        variants: [
          { variantId: "v1", quantity: 6 },
          { variantId: "v2", quantity: 0 },
        ],
      },
    ],
  });
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(
    ok.variantQuantities?.map((u) => [u.variantId, u.quantity, u.index]),
    [
      ["v1", 9, 0],
      ["v2", 1, 1],
    ],
  );
  assert.deepEqual(ok.listingUpdates, [
    {
      listingId: "l-variant",
      variants: [
        { variantId: "v1", quantity: 6, index: 0 },
        { variantId: "v2", quantity: 0, index: 1 },
      ],
    },
  ]);

  const reservedViolation = planInventoryUpdate(variantProduct, [variantListing], {
    variants: [{ variantId: "v1", quantity: 1 }],
  });
  assert.ok(reservedViolation.errors.variants);
  assert.equal(reservedViolation.variantQuantities, undefined);

  const listingReserved = planInventoryUpdate(variantProduct, [variantListing], {
    listings: [
      { listingId: "l-variant", variants: [{ variantId: "v1", quantity: 0 }] },
    ],
  });
  assert.ok(listingReserved.errors.listings);

  const listingRoot = planInventoryUpdate(variantProduct, [variantListing], {
    listings: [{ listingId: "l-variant", quantity: 10 }],
  });
  assert.ok(listingRoot.errors.listings);

  const unknownVariant = planInventoryUpdate(variantProduct, [variantListing], {
    variants: [{ variantId: "missing", quantity: 2 }],
  });
  assert.ok(unknownVariant.errors.variants);
});

test("inventory: plan rejects foreign offers and simple-offer variant payloads", () => {
  const foreign = planInventoryUpdate(simpleProduct, [simpleListing], {
    listings: [{ listingId: "not-mine", quantity: 2 }],
  });
  assert.ok(foreign.errors.listings);
  const variantOnSimple = planInventoryUpdate(simpleProduct, [simpleListing], {
    listings: [{ listingId: "l-simple", variants: [{ variantId: "v1", quantity: 1 }] }],
  });
  assert.ok(variantOnSimple.errors.listings);
  const thresholdOnly = planInventoryUpdate(simpleProduct, [simpleListing], {
    lowStockThreshold: 7,
  });
  assert.deepEqual(thresholdOnly.errors, {});
  assert.equal(thresholdOnly.lowStockThreshold, 7);
  assert.equal(thresholdOnly.productQuantity, undefined);
});

test("inventory: summarizeInventory groups items and builds alert preview", () => {
  const simple = buildInventoryItem(simpleProduct, [simpleListing]);
  const low = buildInventoryItem(
    { ...simpleProduct, _id: "p-low", name: "Low item", quantity: 2, lowStockThreshold: 5 },
    [],
  );
  const out = buildInventoryItem(
    { ...simpleProduct, _id: "p-out", name: "Out item", quantity: 0, lowStockThreshold: 5 },
    [],
  );
  const summary = summarizeInventory([simple, low, out]);
  assert.equal(summary.stats.in_stock.count, 1);
  assert.equal(summary.stats.low_stock.count, 1);
  assert.equal(summary.stats.out_of_stock.count, 1);
  assert.equal(summary.stats.in_stock.totalStock, 14);
  assert.equal(summary.stats.in_stock.totalAvailable, 13);
  assert.equal(summary.lowStockAlerts.length, 2);
  assert.equal(summary.lowStockAlerts[0]._id, "p-out");
  assert.equal(summary.lowStockAlerts[0].quantity, 0);
});
