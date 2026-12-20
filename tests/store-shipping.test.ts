import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveStoreShipping,
  extractCarrierIds,
  parseEstimateDays,
  selectPlatformShipping,
  selectStoreShipping,
  toPublicCarrier,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/store-shipping.ts";

const store = {
  _id: "store-1",
  businessName: "Nova Store",
  pickupAddress: { country: "CM" },
  deliveryFee: 1500,
  freeDeliveryThreshold: 50000,
  deliveryRegions: ["Douala", "Yaoundé"],
  estimatedDeliveryDays: 4,
  deliveryInstructions: "Call on arrival",
};

const expressCarrier = {
  _id: "carrier-express",
  storeId: "store-1",
  name: "Express Delivery",
  contact: "+237600000001",
  email: "express@example.com",
  costWeight: 250,
  freeDeliveryThreshold: 30000,
  deliveryInstructions: "Express courier",
  regionsServed: [
    { region: "Douala", basePrice: 2500, averageDeliveryTime: "1-2 days" },
    { region: "Littoral", basePrice: 3000, averageDeliveryTime: "2 days" },
  ],
};

const economyCarrier = {
  _id: "carrier-economy",
  storeId: "store-1",
  name: "Economy Delivery",
  contact: "+237600000002",
  email: "economy@example.com",
  costWeight: 100,
  freeDeliveryThreshold: null,
  deliveryInstructions: "Economy courier",
  regionsServed: [
    { region: "Douala", basePrice: 1000, averageDeliveryTime: "3-5 days" },
    { region: "Yaoundé", basePrice: 1800, averageDeliveryTime: "4 days" },
  ],
};

test("store shipping: public carrier exposes shipping details without contact data", () => {
  const publicCarrier = toPublicCarrier(expressCarrier);
  assert.equal(publicCarrier._id, "carrier-express");
  assert.equal(publicCarrier.name, "Express Delivery");
  assert.equal(publicCarrier.costWeight, 250);
  assert.equal(publicCarrier.freeDeliveryThreshold, 30000);
  assert.equal(publicCarrier.deliveryInstructions, "Express courier");
  assert.deepEqual(publicCarrier.regionsServed, expressCarrier.regionsServed);
  assert.equal("contact" in publicCarrier, false);
  assert.equal("email" in publicCarrier, false);
});

test("store shipping: preferred offer carrier wins when it serves the address", () => {
  const result = selectStoreShipping({
    store,
    carriers: [expressCarrier, economyCarrier],
    preferredCarrierIds: ["carrier-express"],
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.shipping.carrierId, "carrier-express");
  assert.equal(result.shipping.fee, 2500);
  assert.equal(result.shipping.eta, "1-2 days");
  assert.equal(result.shipping.instructions, "Express courier");
});

test("store shipping: falls back to the cheapest carrier serving the location", () => {
  const result = selectStoreShipping({
    store,
    carriers: [expressCarrier, economyCarrier],
    preferredCarrierIds: ["carrier-express"],
    subtotal: 5000,
    address: { region: "Yaoundé", city: "Yaoundé", country: "CM" },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.shipping.carrierId, "carrier-economy");
  assert.equal(result.shipping.fee, 1800);
  assert.equal(result.shipping.eta, "4 days");
});

test("store shipping: matches customer city against carrier region and supports wildcard", () => {
  const cityMatch = selectStoreShipping({
    store,
    carriers: [expressCarrier, economyCarrier],
    preferredCarrierIds: [],
    subtotal: 1000,
    address: { region: "Littoral", city: "Douala", country: "CM" },
  });
  assert.equal(cityMatch.ok, true);
  if (cityMatch.ok) {
    assert.equal(cityMatch.shipping.carrierId, "carrier-economy");
    assert.equal(cityMatch.shipping.fee, 1000);
  }

  const wildcard = selectStoreShipping({
    store,
    carriers: [
      {
        ...expressCarrier,
        regionsServed: [{ region: "ALL", basePrice: 4000, averageDeliveryTime: "5 days" }],
      },
    ],
    subtotal: 1000,
    address: { region: "Bertoua", city: "Bertoua", country: "CM" },
  });
  assert.equal(wildcard.ok, true);
  if (wildcard.ok) {
    assert.equal(wildcard.shipping.fee, 4000);
    assert.equal(wildcard.shipping.eta, "5 days");
  }
});

test("store shipping: applies carrier free-delivery threshold and rejects unserved locations", () => {
  const free = selectStoreShipping({
    store,
    carriers: [expressCarrier, economyCarrier],
    preferredCarrierIds: ["carrier-express"],
    subtotal: 35000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(free.ok, true);
  if (free.ok) {
    assert.equal(free.shipping.fee, 0);
    assert.equal(free.shipping.basePrice, 2500);
    assert.equal(free.shipping.freeDeliveryThreshold, 30000);
  }

  const none = selectStoreShipping({
    store,
    carriers: [expressCarrier, economyCarrier],
    subtotal: 1000,
    address: { region: "Kribi", city: "Kribi", country: "CM" },
  });
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(none.error, /does not deliver/);
});

test("store shipping: country availability mirrors checkout for codes and English names", () => {
  const countryStore = { ...store, pickupAddress: { country: "CM" } };
  const local = selectStoreShipping({
    store: countryStore,
    carriers: [expressCarrier, economyCarrier],
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "Cameroon" },
  });
  assert.equal(local.ok, true);

  const codeMatch = selectStoreShipping({
    store: countryStore,
    carriers: [expressCarrier],
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "cm" },
  });
  assert.equal(codeMatch.ok, true);

  const abroad = selectStoreShipping({
    store: countryStore,
    carriers: [expressCarrier],
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "Nigeria" },
  });
  assert.equal(abroad.ok, false);
  if (!abroad.ok) assert.match(abroad.error, /does not deliver to the selected country/);

  const wildcardAbroad = selectStoreShipping({
    store: countryStore,
    carriers: [
      {
        ...expressCarrier,
        regionsServed: [{ region: "ALL", basePrice: 5000, averageDeliveryTime: "5 days" }],
      },
    ],
    subtotal: 5000,
    address: { region: "Lagos", city: "Lagos", country: "Nigeria" },
  });
  assert.equal(wildcardAbroad.ok, false);
});

test("store shipping: region matching ignores accents, case and separators", () => {
  const carrierMatch = selectStoreShipping({
    store,
    carriers: [
      {
        ...expressCarrier,
        regionsServed: [
          { region: "nord ouest", basePrice: 2500, averageDeliveryTime: "2 days" },
          { region: "Yaoundé", basePrice: 1800, averageDeliveryTime: "3 days" },
        ],
      },
    ],
    subtotal: 1000,
    address: { region: "Nord-Ouest", city: "Garoua", country: "CM" },
  });
  assert.equal(carrierMatch.ok, true);
  if (carrierMatch.ok) assert.equal(carrierMatch.shipping.fee, 2500);

  const accentMatch = selectStoreShipping({
    store,
    carriers: [
      {
        ...expressCarrier,
        regionsServed: [
          { region: "Yaoundé", basePrice: 1800, averageDeliveryTime: "3 days" },
        ],
      },
    ],
    subtotal: 1000,
    address: { region: "Centre", city: "Yaounde", country: "CM" },
  });
  assert.equal(accentMatch.ok, true);
  if (accentMatch.ok) assert.equal(accentMatch.shipping.fee, 1800);

  const legacyAccent = selectStoreShipping({
    store: { ...store, deliveryRegions: ["Yaounde", "Nord-Ouest"] },
    carriers: [],
    subtotal: 1000,
    address: { region: "Centre", city: "Yaoundé", country: "CM" },
  });
  assert.equal(legacyAccent.ok, true);
  if (legacyAccent.ok) assert.equal(legacyAccent.shipping.fee, 1500);
});

test("store shipping: carrier threshold null overrides legacy store threshold", () => {
  const result = selectStoreShipping({
    store,
    carriers: [economyCarrier],
    subtotal: 60000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.shipping.freeDeliveryThreshold, null);
    assert.equal(result.shipping.fee, 1000);
  }
});

test("store shipping: exact region match wins over wildcard in the same carrier", () => {
  const result = selectStoreShipping({
    store,
    carriers: [
      {
        ...expressCarrier,
        regionsServed: [
          { region: "ALL", basePrice: 9000, averageDeliveryTime: "9 days" },
          { region: "Douala", basePrice: 1500, averageDeliveryTime: "1 day" },
        ],
      },
    ],
    subtotal: 1000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.shipping.fee, 1500);
    assert.equal(result.shipping.eta, "1 day");
  }
});

test("store shipping: legacy store delivery fields work only when the store has no carriers", () => {
  const legacy = selectStoreShipping({
    store,
    carriers: [],
    subtotal: 10000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(legacy.shipping.carrierId, null);
    assert.equal(legacy.shipping.carrierName, "Store delivery");
    assert.equal(legacy.shipping.fee, 1500);
    assert.equal(legacy.shipping.eta, "4 days");
    assert.equal(legacy.shipping.instructions, "Call on arrival");
  }

  const legacyFree = selectStoreShipping({
    store,
    carriers: [],
    subtotal: 60000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(legacyFree.ok, true);
  if (legacyFree.ok) assert.equal(legacyFree.shipping.fee, 0);

  const rejected = selectStoreShipping({
    store,
    carriers: [],
    subtotal: 1000,
    address: { region: "Kribi", city: "Kribi", country: "CM" },
  });
  assert.equal(rejected.ok, false);
});

test("platform shipping: matches carriers by location, not by product carrier", () => {
  const platformA = {
    _id: "platform-a",
    storeId: null,
    name: "Platform A",
    regionsServed: [{ region: "Douala", basePrice: 2000, averageDeliveryTime: "2 days" }],
    costWeight: 100,
    freeDeliveryThreshold: null,
    deliveryInstructions: null,
  };
  const platformB = {
    _id: "platform-b",
    storeId: null,
    name: "Platform B",
    regionsServed: [{ region: "Douala", basePrice: 1200, averageDeliveryTime: "3 days" }],
    costWeight: 50,
    freeDeliveryThreshold: 20000,
    deliveryInstructions: "Leave at desk",
  };

  const auto = selectPlatformShipping({
    carriers: [platformA, platformB, expressCarrier],
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(auto.ok, true);
  if (auto.ok) {
    assert.equal(auto.shipping.carrierId, "platform-b");
    assert.equal(auto.shipping.fee, 1200);
    assert.equal(auto.shipping.eta, "3 days");
  }

  const selected = selectPlatformShipping({
    carriers: [platformA, platformB, expressCarrier],
    carrierId: "platform-a",
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(selected.ok, true);
  if (selected.ok) {
    assert.equal(selected.shipping.carrierId, "platform-a");
    assert.equal(selected.shipping.fee, 2000);
  }

  const storeCarrierAsPlatform = selectPlatformShipping({
    carriers: [platformA, expressCarrier],
    carrierId: "carrier-express",
    subtotal: 5000,
    address: { region: "Douala", city: "Douala", country: "CM" },
  });
  assert.equal(storeCarrierAsPlatform.ok, false);

  const none = selectPlatformShipping({
    carriers: [platformA, platformB],
    subtotal: 5000,
    address: { region: "Kribi", city: "Kribi", country: "CM" },
  });
  assert.equal(none.ok, false);
});

test("store shipping: derive summary from carriers and carry ids/thresholds", () => {
  const summary = deriveStoreShipping(store, [expressCarrier, economyCarrier]);
  assert.equal(summary.shippingCarriers.length, 2);
  assert.deepEqual(summary.deliveryRegions, ["Douala", "Littoral", "Yaoundé"]);
  assert.equal(summary.deliveryFee, 1000);
  assert.equal(summary.estimatedDeliveryDays, 4);
  assert.equal(summary.freeDeliveryThreshold, 50000);
  assert.equal(summary.deliveryInstructions, "Call on arrival");

  const fallback = deriveStoreShipping(store, []);
  assert.deepEqual(fallback.shippingCarriers, []);
  assert.deepEqual(fallback.deliveryRegions, ["Douala", "Yaoundé"]);
  assert.equal(fallback.deliveryFee, 1500);
});

test("store shipping: carrier ids and delivery-time parser handle picker shapes", () => {
  assert.deepEqual(extractCarrierIds("carrier-1"), ["carrier-1"]);
  assert.deepEqual(extractCarrierIds(["carrier-1", { value: "carrier-2" }]), [
    "carrier-1",
    "carrier-2",
  ]);
  assert.deepEqual(extractCarrierIds({ _id: "carrier-3", name: "X" }), ["carrier-3"]);
  assert.deepEqual(extractCarrierIds(null), []);
  assert.equal(parseEstimateDays("2-4 days"), 4);
  assert.equal(parseEstimateDays("", 6), 6);
  assert.equal(parseEstimateDays("up to 7 days"), 7);
  assert.equal(parseEstimateDays("24 hours"), 1);
  assert.equal(parseEstimateDays("48 hours"), 2);
});
