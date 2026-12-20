import type { Request, Response } from "express";
import mongoose from "mongoose";
import { normalizeRegionKey } from "../utils/store-shipping.js";
import Carrier from "../models/Carrier.js";
import Product from "../models/Product.js";
import SellerListing from "../models/SellerListing.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function toObjectIdOrThrow(id: string, field = "id"): mongoose.Types.ObjectId {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ [field]: [`Invalid ${field}`] });
  }
  return new mongoose.Types.ObjectId(id);
}

function parseFreeThreshold(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw new ValidationError({
      freeDeliveryThreshold: ["Free delivery threshold must be zero or greater."],
    });
  }
  return numeric;
}

function parseDeliveryInstructions(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return String(value).trim().slice(0, 1000) || null;
}

function sanitizeRegions(raw: any): any[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => {
    if (!r || typeof r !== "object")
      throw new ValidationError({ regionsServed: ["Invalid region"] });
    if (!r.region)
      throw new ValidationError({
        regionsServed: ["region required for each region"],
      });
    if (!r.averageDeliveryTime)
      throw new ValidationError({
        regionsServed: ["averageDeliveryTime required"],
      });
    const basePrice =
      typeof r.basePrice === "number"
        ? r.basePrice
        : parseFloat(String(r.basePrice));
    if (!Number.isFinite(basePrice) || basePrice < 0)
      throw new ValidationError({
        regionsServed: ["basePrice must be a non-negative number"],
      });
    return {
      region: String(r.region),
      basePrice,
      averageDeliveryTime: String(r.averageDeliveryTime),
    };
  });
}

/* ------------------------------- CREATE --------------------------------- */

export async function createCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const body = req.body ?? {};
  const name = String(body.name ?? "").trim();
  const contact = String(body.contact ?? "").trim();
  const email = String(body.email ?? "").trim();
  if (!name || !contact || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new ValidationError({
      name: name ? undefined : ["name required"],
      contact: contact ? undefined : ["contact required"],
      email: !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? undefined : ["Enter a valid contact email."],
    });
  }

  const costWeight =
    typeof body.costWeight === "number"
      ? body.costWeight
      : parseFloat(String(body.costWeight));
  if (!Number.isFinite(costWeight))
    throw new ValidationError({ costWeight: ["Must be a number"] });

  const regionsServed = sanitizeRegions(body.regionsServed);
  const freeDeliveryThreshold = parseFreeThreshold(body.freeDeliveryThreshold);
  const deliveryInstructions = parseDeliveryInstructions(body.deliveryInstructions);

  await connection();
  const carrier = new Carrier({
    name,
    contact,
    email,
    regionsServed,
    costWeight,
    ...(freeDeliveryThreshold !== undefined ? { freeDeliveryThreshold } : {}),
    ...(deliveryInstructions !== undefined ? { deliveryInstructions } : {}),
  });
  await carrier.save();

  res.status(201).json({ success: true, data: carrier.toJSON() });
}

/* -------------------------------- LIST ---------------------------------- */

export async function getCarriers(_req: Request, res: Response): Promise<void> {
  await connection();
  const carriers = await Carrier.find({ storeId: null }).lean();
  res.json({
    data: carriers.map((c: any) => ({
      ...c,
      _id: c._id.toString(),
    })),
  });
}

/** List carriers owned by the authenticated store. */
export async function getMyStoreCarriers(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const storeId = new mongoose.Types.ObjectId(req.seller!.id);
  const carriers = await Carrier.find({ storeId }).sort({ name: 1 }).lean();
  res.json({
    data: carriers.map((carrier: any) => ({
      _id: String(carrier._id),
      name: carrier.name,
      contact: carrier.contact,
      email: carrier.email,
      regionsServed: carrier.regionsServed ?? [],
      costWeight: carrier.costWeight ?? 0,
      freeDeliveryThreshold: carrier.freeDeliveryThreshold ?? null,
      deliveryInstructions: carrier.deliveryInstructions ?? null,
    })),
  });
}

/** Create a carrier that belongs only to the authenticated store. */
export async function createMyStoreCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const body = req.body ?? {};
  const name = String(body.name ?? "").trim();
  const contact = String(body.contact ?? "").trim();
  const email = String(body.email ?? "").trim();
  if (!name || !contact || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new ValidationError({
      name: name ? undefined : ["name required"],
      contact: contact ? undefined : ["contact required"],
      email: !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? undefined : ["Enter a valid contact email."],
    });
  }

  const costWeight =
    typeof body.costWeight === "number"
      ? body.costWeight
      : parseFloat(String(body.costWeight));
  if (!Number.isFinite(costWeight) || costWeight < 0) {
    throw new ValidationError({ costWeight: ["Must be a non-negative number"] });
  }

  await connection();
  const regionsServed = sanitizeRegions(body.regionsServed);
  if (regionsServed.length === 0) {
    throw new ValidationError({ regionsServed: ["Add at least one delivery region."] });
  }
  const freeDeliveryThreshold = parseFreeThreshold(body.freeDeliveryThreshold);
  const deliveryInstructions = parseDeliveryInstructions(body.deliveryInstructions);
  const carrier = await Carrier.create({
    storeId: new mongoose.Types.ObjectId(req.seller!.id),
    name,
    contact,
    email: email.toLowerCase(),
    regionsServed,
    costWeight,
    ...(freeDeliveryThreshold !== undefined ? { freeDeliveryThreshold } : {}),
    ...(deliveryInstructions !== undefined ? { deliveryInstructions } : {}),
  });
  res.status(201).json({ success: true, data: carrier.toJSON() });
}

/** Update only a carrier that belongs to the authenticated store. */
export async function updateMyStoreCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "carrierId");
  toObjectIdOrThrow(id, "carrierId");
  await connection();
  const carrier = await Carrier.findOne({
    _id: id,
    storeId: new mongoose.Types.ObjectId(req.seller!.id),
  });
  if (!carrier) throw new AppError("Carrier not found for this store.", 404);

  const body = req.body ?? {};
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) throw new ValidationError({ name: ["Carrier name is required."] });
    carrier.name = name;
  }
  if (body.contact !== undefined) {
    const contact = String(body.contact).trim();
    if (!contact) throw new ValidationError({ contact: ["Contact number is required."] });
    carrier.contact = contact;
  }
  if (body.email !== undefined) {
    const email = String(body.email).trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ValidationError({ email: ["Enter a valid contact email."] });
    }
    carrier.email = email;
  }
  if (body.costWeight !== undefined) {
    const costWeight = Number(body.costWeight);
    if (!Number.isFinite(costWeight) || costWeight < 0) {
      throw new ValidationError({ costWeight: ["Cost per kg must be zero or greater."] });
    }
    carrier.costWeight = costWeight;
  }
  if (body.regionsServed !== undefined) {
    const regionsServed = sanitizeRegions(body.regionsServed);
    if (regionsServed.length === 0) {
      throw new ValidationError({ regionsServed: ["Add at least one delivery region."] });
    }
    carrier.regionsServed = regionsServed;
  }
  const freeDeliveryThreshold = parseFreeThreshold(body.freeDeliveryThreshold);
  if (freeDeliveryThreshold !== undefined) {
    carrier.freeDeliveryThreshold = freeDeliveryThreshold;
  }
  const deliveryInstructions = parseDeliveryInstructions(body.deliveryInstructions);
  if (deliveryInstructions !== undefined) {
    carrier.deliveryInstructions = deliveryInstructions;
  }

  await carrier.save();
  res.json({ success: true, data: carrier.toJSON() });
}

/** Delete a store carrier only after it is no longer used by store offers. */
export async function deleteMyStoreCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "carrierId");
  toObjectIdOrThrow(id, "carrierId");
  await connection();
  const storeId = new mongoose.Types.ObjectId(req.seller!.id);
  const carrier = await Carrier.findOne({ _id: id, storeId }).select("_id").lean();
  if (!carrier) throw new AppError("Carrier not found for this store.", 404);

  const inUse = await SellerListing.exists({
    sellerId: storeId,
    $or: [
      { "attributes.carrier": id },
      { "variants.attributes.carrier": id },
    ],
  });
  if (inUse) {
    throw new AppError("This carrier is used by an offer. Remove it from the offer before deleting it.", 409);
  }

  await Carrier.deleteOne({ _id: id, storeId });
  res.json({ success: true });
}

export async function getCarrierById(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  toObjectIdOrThrow(id);
  await connection();
  // Admin carrier routes manage platform carriers only; store-owned carriers
  // use /api/sellers/me/carriers with store scoping and in-use checks.
  const carrier = await Carrier.findOne({ _id: id, storeId: null }).lean();
  if (!carrier) throw new AppError("Carrier not found", 404);
  res.json({ data: { ...carrier, _id: (carrier as any)._id.toString() } });
}

/* ------------------------------- UPDATE --------------------------------- */

export async function updateCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  toObjectIdOrThrow(id);
  await connection();

  const body = req.body ?? {};
  const update: Record<string, any> = {};
  if (body.name !== undefined) update.name = String(body.name).trim();
  if (body.contact !== undefined) update.contact = String(body.contact).trim();
  if (body.email !== undefined) {
    const email = String(body.email).trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ValidationError({ email: ["Enter a valid contact email."] });
    }
    update.email = email;
  }
  if (body.costWeight !== undefined) {
    const cw =
      typeof body.costWeight === "number"
        ? body.costWeight
        : parseFloat(String(body.costWeight));
    if (!Number.isFinite(cw))
      throw new ValidationError({ costWeight: ["Must be a number"] });
    update.costWeight = cw;
  }
  if (body.regionsServed !== undefined) {
    update.regionsServed = sanitizeRegions(body.regionsServed);
  }
  const freeDeliveryThreshold = parseFreeThreshold(body.freeDeliveryThreshold);
  if (freeDeliveryThreshold !== undefined) {
    update.freeDeliveryThreshold = freeDeliveryThreshold;
  }
  const deliveryInstructions = parseDeliveryInstructions(body.deliveryInstructions);
  if (deliveryInstructions !== undefined) {
    update.deliveryInstructions = deliveryInstructions;
  }

  const updated = await Carrier.findOneAndUpdate(
    { _id: id, storeId: null },
    { $set: update },
    { new: true, runValidators: true },
  );
  if (!updated) throw new AppError("Carrier not found", 404);
  res.json({ success: true, data: updated.toJSON() });
}

/* ------------------------------- DELETE --------------------------------- */

export async function deleteCarrier(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  toObjectIdOrThrow(id);
  await connection();

  // Only platform carriers can be deleted here; store carriers require the
  // store-scoped endpoint and its in-use check.
  const deleted = await Carrier.findOneAndDelete({ _id: id, storeId: null });
  if (!deleted) throw new AppError("Carrier not found", 404);
  await Product.updateMany({ carrier: id }, { $unset: { carrier: "" } });
  res.json({ success: true, message: "Carrier deleted" });
}

/* ------------------------ CALCULATE SHIPPING ---------------------------- */

export async function calculateShippingPrice(
  req: Request,
  res: Response,
): Promise<void> {
  const { carrierId, region, weight } = req.body ?? {};
  if (!carrierId || typeof carrierId !== "string") {
    throw new ValidationError({ carrierId: ["carrierId required"] });
  }
  if (!region || typeof region !== "string") {
    throw new ValidationError({ region: ["region required"] });
  }
  toObjectIdOrThrow(carrierId, "carrierId");

  await connection();
  const carrier = await Carrier.findById(carrierId);
  if (!carrier) throw new AppError("Carrier not found", 404);

  const regionDetails: any = carrier.regionsServed.find(
    (r: any) => normalizeRegionKey(r.region) === normalizeRegionKey(region),
  );
  if (!regionDetails) {
    throw new AppError(`Region ${region} is not served by this carrier`, 404);
  }

  const basePrice = regionDetails.basePrice;
  const costWeight = carrier.costWeight || 0;
  const w = Number(weight) || 0;
  const subtotal = Number(req.body?.subtotal);
  const threshold =
    carrier.freeDeliveryThreshold == null
      ? null
      : Number(carrier.freeDeliveryThreshold);
  const freeDelivery =
    threshold !== null &&
    Number.isFinite(threshold) &&
    threshold >= 0 &&
    Number.isFinite(subtotal) &&
    subtotal >= threshold;
  const shippingPrice = freeDelivery ? 0 : basePrice + w * costWeight;

  res.json({
    data: {
      ...(regionDetails.toObject?.() ?? regionDetails),
      _id: regionDetails._id?.toString(),
      carrierId: String(carrier._id),
      carrierName: carrier.name,
      averageDeliveryTime: regionDetails.averageDeliveryTime,
      freeDeliveryThreshold: threshold,
      deliveryInstructions: carrier.deliveryInstructions ?? null,
      shippingPrice,
    },
  });
}
