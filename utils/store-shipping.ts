/**
 * Store shipping is modeled by the store's Carrier documents. Each carrier
 * owns its serving regions (`regionsServed`: region, base price and average
 * delivery time), per-kg cost, optional free-delivery threshold and delivery
 * instructions. Storefronts and checkout select the overlapping carrier (or
 * the carrier actually chosen on the offer) and calculate the shipping fee,
 * ETA and instructions from that carrier.
 */

export interface ShippingAddressLike {
  street?: string;
  city?: string;
  region?: string;
  address?: string;
  country?: string;
}

export interface CarrierRegionLike {
  region: string;
  basePrice: number;
  averageDeliveryTime: string;
}

export interface CarrierLike {
  _id?: unknown;
  storeId?: unknown;
  name?: string;
  contact?: string;
  email?: string;
  regionsServed?: CarrierRegionLike[];
  costWeight?: number;
  freeDeliveryThreshold?: number | null;
  deliveryInstructions?: string | null;
}

export interface PublicCarrier {
  _id: string;
  name: string;
  regionsServed: CarrierRegionLike[];
  costWeight: number;
  freeDeliveryThreshold: number | null;
  deliveryInstructions: string | null;
}

export interface StoreLike {
  _id?: unknown;
  businessName?: string;
  pickupAddress?: { country?: string } | null;
  /** Public storefront projection of the pickup country (no street address). */
  pickupCountry?: string | null;
  pickupCountryName?: string | null;
  deliveryFee?: number;
  freeDeliveryThreshold?: number | null;
  deliveryRegions?: string[];
  estimatedDeliveryDays?: number;
  deliveryInstructions?: string | null;
}

export interface SelectedShipping {
  carrier: PublicCarrier | null;
  carrierId: string | null;
  carrierName: string;
  region: CarrierRegionLike;
  basePrice: number;
  fee: number;
  eta: string;
  instructions: string | null;
  freeDeliveryThreshold: number | null;
}

export type ShippingSelectionResult =
  | { ok: true; shipping: SelectedShipping }
  | { ok: false; error: string };

export interface StoreShippingSummary {
  shippingCarriers: PublicCarrier[];
  deliveryRegions: string[];
  deliveryFee: number;
  estimatedDeliveryDays: number;
  freeDeliveryThreshold: number | null;
  deliveryInstructions: string | null;
}

const WILDCARD_REGIONS = new Set(["all", "*", "anywhere", "nationwide"]);

function clean(value: unknown, max = 200): string {
  return String(value ?? "").trim().slice(0, max);
}

/**
 * Canonical region key used only for matching: case/diacritic insensitive,
 * with hyphens, underscores, slashes and apostrophes treated as spaces. This
 * lets "Yaoundé" match a legacy "Yaounde" region and "Nord-Ouest" match
 * "nord ouest" without changing the display names.
 */
export function normalizeRegionKey(value: unknown): string {
  return clean(value, 120)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, " ")
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function toPublicCarrier(carrier: CarrierLike): PublicCarrier {
  const regions = Array.isArray(carrier.regionsServed) ? carrier.regionsServed : [];
  return {
    _id: String(carrier._id ?? ""),
    name: clean(carrier.name, 120),
    regionsServed: regions
      .map((region) => ({
        region: clean(region?.region, 100),
        basePrice: Math.max(0, Number(region?.basePrice) || 0),
        averageDeliveryTime: clean(region?.averageDeliveryTime, 80),
      }))
      .filter((region) => region.region),
    costWeight: Math.max(0, Number(carrier.costWeight) || 0),
    freeDeliveryThreshold:
      carrier.freeDeliveryThreshold == null ||
      !Number.isFinite(Number(carrier.freeDeliveryThreshold))
        ? null
        : Math.max(0, Number(carrier.freeDeliveryThreshold)),
    deliveryInstructions: clean(carrier.deliveryInstructions, 1000) || null,
  };
}

/**
 * Read carrier ids out of an offer/variant attribute value. Handles a single
 * id, an array of ids, populated carrier objects and option objects.
 */
export function extractCarrierIds(value: unknown, depth = 0): string[] {
  if (depth > 3 || value == null || value === "") return [];
  if (typeof value === "string" || typeof value === "number") {
    const raw = String(value).trim();
    return raw ? [raw] : [];
  }
  if (Array.isArray(value)) {
    return Array.from(new Set(value.flatMap((entry) => extractCarrierIds(entry, depth + 1))));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["_id", "id", "value", "carrierId", "carrier"]) {
      if (record[key] !== undefined && record[key] !== null && record[key] !== value) {
        const ids = extractCarrierIds(record[key], depth + 1);
        if (ids.length) return ids;
      }
    }
  }
  return [];
}

export function destinationRegionSet(address: ShippingAddressLike | null | undefined): Set<string> {
  const values = [address?.region, address?.city]
    .map((value) => normalizeRegionKey(value))
    .filter(Boolean);
  return new Set(values);
}

/** Match an address against one carrier's serving regions. */
export function matchCarrierRegion(
  carrier: CarrierLike,
  address: ShippingAddressLike | null | undefined,
): CarrierRegionLike | null {
  const destination = destinationRegionSet(address);
  if (destination.size === 0) return null;
  const regions = Array.isArray(carrier.regionsServed) ? carrier.regionsServed : [];
  const exact = regions.find((region) =>
    destination.has(normalizeRegionKey(region?.region)),
  );
  if (exact) {
    return {
      region: clean(exact.region, 100),
      basePrice: Math.max(0, Number(exact.basePrice) || 0),
      averageDeliveryTime: clean(exact.averageDeliveryTime, 80),
    };
  }
  const wildcard = regions.find((region) =>
    WILDCARD_REGIONS.has(normalizeRegionKey(region?.region)),
  );
  if (!wildcard) return null;
  return {
    region: clean(address?.region || address?.city || wildcard.region, 100),
    basePrice: Math.max(0, Number(wildcard.basePrice) || 0),
    averageDeliveryTime: clean(wildcard.averageDeliveryTime, 80),
  };
}

export function parseEstimateDays(
  averageDeliveryTime: string | null | undefined,
  fallback = 3,
): number {
  const text = String(averageDeliveryTime ?? "");
  const numbers = (text.match(/\d+(?:\.\d+)?/g) ?? [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (numbers.length === 0) return fallback;
  // Ranges such as "2-4 days" use the upper bound so seller/order estimates
  // match the "up to" delivery date shown on storefronts. Hour-only windows
  // ("24 hours") convert to at least one day.
  const max = Math.max(...numbers);
  const hoursOnly = /hour|hr/i.test(text) && !/day/i.test(text);
  const days = hoursOnly ? max / 24 : max;
  const rounded = Math.round(days);
  if (!Number.isFinite(rounded) || rounded < 1) return fallback;
  return Math.min(90, rounded);
}

/** English display name for the store's pickup country plus its code. */
export function storeCountryInfo(store: StoreLike | null | undefined): {
  pickupCountry: string;
  pickupCountryName: string;
} {
  const raw = clean(
    store?.pickupCountry ?? store?.pickupAddress?.country ?? "",
    2,
  ).toUpperCase();
  if (!/^[A-Z]{2}$/.test(raw)) {
    return { pickupCountry: "", pickupCountryName: "" };
  }
  let name = "";
  try {
    name = new Intl.DisplayNames(["en"], { type: "region" }).of(raw) ?? "";
  } catch {
    name = "";
  }
  return { pickupCountry: raw, pickupCountryName: clean(name, 80) };
}

/**
 * Mirrors checkout's country availability check: an empty store country or
 * empty customer country does not block shipping. Customers may provide the
 * two-letter code or the English country name.
 */
export function storeServesCountry(
  store: StoreLike | null | undefined,
  address: ShippingAddressLike | null | undefined,
): boolean {
  const { pickupCountry, pickupCountryName } = storeCountryInfo(store);
  if (!pickupCountry) return true;
  const buyer = clean(address?.country, 80);
  if (!buyer) return true;
  return (
    buyer.toUpperCase() === pickupCountry ||
    (pickupCountryName !== "" &&
      buyer.toLocaleLowerCase() === pickupCountryName.toLocaleLowerCase())
  );
}

function cheapestCandidate<T extends { carrier: CarrierLike; region: CarrierRegionLike }>(
  candidates: T[],
): T | null {
  if (!candidates.length) return null;
  return [...candidates].sort((a, b) => {
    const priceDiff =
      Math.max(0, Number(a.region.basePrice) || 0) -
      Math.max(0, Number(b.region.basePrice) || 0);
    if (priceDiff !== 0) return priceDiff;
    const nameDiff = clean(a.carrier.name, 120).localeCompare(clean(b.carrier.name, 120));
    if (nameDiff !== 0) return nameDiff;
    return String(a.carrier._id ?? "").localeCompare(String(b.carrier._id ?? ""));
  })[0];
}

function effectiveThreshold(
  carrier: CarrierLike | null,
  store: StoreLike | null,
): number | null {
  // A selected carrier's own threshold (including null = none) wins; legacy
  // store-level threshold is only used when no carrier model applies.
  const raw = carrier ? carrier.freeDeliveryThreshold ?? null : store?.freeDeliveryThreshold ?? null;
  if (raw === null || raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function feeWithThreshold(basePrice: number, subtotal: number, threshold: number | null): number {
  const base = Math.max(0, Number(basePrice) || 0);
  if (threshold !== null && threshold >= 0 && subtotal >= threshold) return 0;
  return base;
}

/**
 * Pick the carrier for one store fulfilment group.
 *
 * Preference order:
 *  1. a store carrier selected on the offer/variant that serves the address;
 *  2. the cheapest store carrier whose serving regions overlap the address;
 *  3. legacy Store delivery fields when the store has no Carrier documents.
 */
export function selectStoreShipping(input: {
  store: StoreLike;
  carriers: CarrierLike[];
  preferredCarrierIds?: unknown;
  subtotal?: number;
  address: ShippingAddressLike;
}): ShippingSelectionResult {
  const { store, carriers, subtotal = 0, address } = input;
  const storeName = clean(store.businessName, 120) || "This store";
  const preferred = new Set(extractCarrierIds(input.preferredCarrierIds));
  const usableCarriers = (carriers ?? []).filter(Boolean);

  if (!storeServesCountry(store, address)) {
    return {
      ok: false,
      error: `${storeName} does not deliver to the selected country.`,
    };
  }

  if (usableCarriers.length > 0) {
    const serving = usableCarriers
      .map((carrier) => ({ carrier, region: matchCarrierRegion(carrier, address) }))
      .filter((entry): entry is { carrier: CarrierLike; region: CarrierRegionLike } => Boolean(entry.region));
    if (serving.length === 0) {
      return {
        ok: false,
        error: `${storeName} does not deliver to the selected city or region.`,
      };
    }
    const preferredServing = preferred.size
      ? serving.filter((entry) => preferred.has(String(entry.carrier._id ?? "")))
      : [];
    const chosen = cheapestCandidate(preferredServing.length ? preferredServing : serving)!;
    const threshold = effectiveThreshold(chosen.carrier, store);
    const basePrice = Math.max(0, Number(chosen.region.basePrice) || 0);
    return {
      ok: true,
      shipping: {
        carrier: toPublicCarrier(chosen.carrier),
        carrierId: chosen.carrier._id ? String(chosen.carrier._id) : null,
        carrierName: clean(chosen.carrier.name, 120) || "Store delivery",
        region: chosen.region,
        basePrice,
        fee: feeWithThreshold(basePrice, subtotal, threshold),
        eta: chosen.region.averageDeliveryTime || `${Math.max(1, Number(store.estimatedDeliveryDays) || 3)} days`,
        instructions: chosen.carrier.deliveryInstructions ?? store.deliveryInstructions ?? null,
        freeDeliveryThreshold: threshold,
      },
    };
  }

  // Legacy fallback for stores that have not created carrier records yet.
  const destination = destinationRegionSet(address);
  if (destination.size === 0) {
    return { ok: false, error: "Enter your delivery city or region to calculate shipping." };
  }
  const allowedRegions = (store.deliveryRegions ?? [])
    .map((value) => normalizeRegionKey(value))
    .filter(Boolean);
  const allowed =
    allowedRegions.some((region) => WILDCARD_REGIONS.has(region)) ||
    allowedRegions.some((region) => destination.has(region));
  if (!allowed) {
    return {
      ok: false,
      error: `${storeName} does not deliver to the selected city or region.`,
    };
  }
  const basePrice = Math.max(0, Number(store.deliveryFee) || 0);
  const threshold = effectiveThreshold(null, store);
  const eta = `${Math.max(1, Math.min(90, Number(store.estimatedDeliveryDays) || 3))} days`;
  return {
    ok: true,
    shipping: {
      carrier: null,
      carrierId: null,
      carrierName: "Store delivery",
      region: {
        region: clean(address.region || address.city, 100),
        basePrice,
        averageDeliveryTime: eta,
      },
      basePrice,
      fee: feeWithThreshold(basePrice, subtotal, threshold),
      eta,
      instructions: store.deliveryInstructions ?? null,
      freeDeliveryThreshold: threshold,
    },
  };
}

/**
 * Pick a platform carrier (storeId: null) for legacy Novaorizon-managed items.
 * The product-level carrier is no longer used; carriers are matched by the
 * customer's location (or the explicitly selected carrier id).
 */
export function selectPlatformShipping(input: {
  carriers: CarrierLike[];
  carrierId?: string | null;
  subtotal?: number;
  address: ShippingAddressLike;
}): ShippingSelectionResult {
  const { carriers, subtotal = 0, address } = input;
  const platformCarriers = (carriers ?? []).filter((carrier) => !carrier.storeId);
  const selectedId = clean(input.carrierId, 60);
  let chosen: { carrier: CarrierLike; region: CarrierRegionLike } | null = null;

  if (selectedId) {
    const carrier = platformCarriers.find((entry) => String(entry._id ?? "") === selectedId);
    if (!carrier) {
      return { ok: false, error: "Shipping is not available for the selected address." };
    }
    const region = matchCarrierRegion(carrier, address);
    if (!region) {
      return { ok: false, error: "Shipping is not available for the selected address." };
    }
    chosen = { carrier, region };
  } else {
    const serving = platformCarriers
      .map((carrier) => ({ carrier, region: matchCarrierRegion(carrier, address) }))
      .filter((entry): entry is { carrier: CarrierLike; region: CarrierRegionLike } => Boolean(entry.region));
    chosen = cheapestCandidate(serving);
    if (!chosen) {
      return { ok: false, error: "Shipping is not available for the selected address." };
    }
  }

  const threshold = effectiveThreshold(chosen.carrier, null);
  const basePrice = Math.max(0, Number(chosen.region.basePrice) || 0);
  const carrierName = clean(chosen.carrier.name, 120) || "Carrier";
  return {
    ok: true,
    shipping: {
      carrier: toPublicCarrier(chosen.carrier),
      carrierId: chosen.carrier._id ? String(chosen.carrier._id) : null,
      carrierName,
      region: chosen.region,
      basePrice,
      fee: feeWithThreshold(basePrice, subtotal, threshold),
      eta: chosen.region.averageDeliveryTime,
      instructions: chosen.carrier.deliveryInstructions ?? null,
      freeDeliveryThreshold: threshold,
    },
  };
}

/** Backwards-compatible shipping summary derived from the store's carriers. */
export function deriveStoreShipping(
  store: StoreLike,
  carriers: CarrierLike[],
): StoreShippingSummary {
  const publicCarriers = (carriers ?? []).filter(Boolean).map(toPublicCarrier);
  const fallbackRegions = Array.isArray(store.deliveryRegions)
    ? store.deliveryRegions.map((value) => clean(value, 100)).filter(Boolean)
    : [];
  const fallbackFee = Math.max(0, Number(store.deliveryFee) || 0);
  const fallbackDays = Math.max(1, Math.min(90, Number(store.estimatedDeliveryDays) || 3));
  if (publicCarriers.length === 0) {
    return {
      shippingCarriers: [],
      deliveryRegions: fallbackRegions,
      deliveryFee: fallbackFee,
      estimatedDeliveryDays: fallbackDays,
      freeDeliveryThreshold:
        store.freeDeliveryThreshold == null ? null : Number(store.freeDeliveryThreshold),
      deliveryInstructions: store.deliveryInstructions ?? null,
    };
  }
  const regions = Array.from(
    new Set(
      publicCarriers.flatMap((carrier) =>
        carrier.regionsServed.map((region) => region.region),
      ),
    ),
  );
  const prices = publicCarriers.flatMap((carrier) =>
    carrier.regionsServed.map((region) => region.basePrice),
  );
  return {
    shippingCarriers: publicCarriers,
    deliveryRegions: regions.length ? regions : fallbackRegions,
    deliveryFee: prices.length ? Math.min(...prices) : fallbackFee,
    estimatedDeliveryDays: fallbackDays,
    freeDeliveryThreshold:
      store.freeDeliveryThreshold == null ? null : Number(store.freeDeliveryThreshold),
    deliveryInstructions: store.deliveryInstructions ?? null,
  };
}

