import type { Request, Response } from "express";
import mongoose from "mongoose";
import slugify from "slugify";
import { randomBytes } from "node:crypto";
import Store from "../models/Store.js";
import Carrier from "../models/Carrier.js";
import User from "../models/User.js";
import { connection } from "../config/db.js";
import {
  AppError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from "../middleware/error.middleware.js";
import { signToken } from "../utils/jwt.js";
import {
  cookieOptions,
  resolveAudience,
  sessionCookieName,
} from "../utils/auth-cookies.js";
import type { AppRole } from "../types/auth.js";

/**
 * Clean self-serve seller onboarding for signed-in customers:
 *   step 1 Account  -> name, contact phone, preferred UI language
 *   step 2 Store    -> business identity, pickup address, delivery rules
 *   step 3 Payment  -> Mobile Money payout details
 *   submit          -> store approved + role upgraded to seller
 */

const PAYOUT_OPERATORS = ["CM_MTNMOBILEMONEY", "CM_ORANGEMONEY", "CM_EUMM"];
const LANGUAGES = ["en", "fr"];

function clean(value: unknown, max = 300): string {
  return String(value ?? "").trim().slice(0, max);
}

function normalizedPhone(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  const local = digits.startsWith("237") ? digits.slice(3) : digits;
  return local.length === 9 ? `+237${local}` : "";
}

function validEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function makeSlug(businessName: string): string {
  const base = slugify(businessName || "store", { lower: true, strict: true });
  return `${base || "store"}-${randomBytes(3).toString("hex")}`;
}

function userPhone(user: any): { countryCode: string; number: string } {
  const phone = user?.phone;
  if (phone && typeof phone === "object") {
    return {
      countryCode: clean(phone.countryCode ?? "+237", 10) || "+237",
      number: clean(phone.number ?? phone.e164 ?? "", 30),
    };
  }
  return { countryCode: "+237", number: "" };
}

async function ownedStore(userId: string): Promise<any> {
  return Store.findOne({ ownerUserId: new mongoose.Types.ObjectId(userId) })
    .sort({ createdAt: 1 })
    .lean();
}

function stepsFor(user: any, store: any) {
  // Account details are collected during signup (name, email, phone), so
  // onboarding for a signed-in account consists of Store -> Payment only.
  const accountComplete = Boolean(
    clean(user?.name, 160) && validEmail(clean(user?.email, 200)),
  );
  const pickup = store?.pickupAddress ?? {};
  const storeComplete = Boolean(
    store &&
      clean(store.businessName, 160) &&
      clean(store.legalName, 160) &&
      clean(store.phone, 40) &&
      validEmail(clean(store.email, 200)) &&
      clean(pickup.street, 240) &&
      clean(pickup.city, 100) &&
      clean(pickup.region, 100) &&
      clean(pickup.country, 2).length === 2 &&
      Array.isArray(store.deliveryRegions) &&
      store.deliveryRegions.length > 0,
  );
  const payout = store?.payoutDetails ?? {};
  const paymentComplete = Boolean(
    store &&
      clean(payout.beneficiaryName, 160) &&
      clean(payout.phone, 20) &&
      PAYOUT_OPERATORS.includes(String(payout.operator ?? "")),
  );
  // Step numbers stay API-compatible (2 = store, 3 = payment, 4 = complete);
  // the UI renders them as store step 1 and payment step 2.
  const currentStep = !storeComplete ? 2 : !paymentComplete ? 3 : 4;
  return { accountComplete, storeComplete, paymentComplete, currentStep };
}

function payloadFor(user: any, store: any) {
  const steps = stepsFor(user, store);
  const phone = userPhone(user);
  return {
    user: {
      _id: String(user._id),
      name: user.name ?? null,
      email: user.email ?? null,
      phone,
      role: user.role ?? "customer",
      language: clean(user?.preferences?.language, 5) || "en",
    },
    store: store
      ? {
          _id: String(store._id),
          businessName: store.businessName ?? "",
          legalName: store.legalName ?? "",
          email: store.email ?? "",
          phone: store.phone ?? "",
          website: store.website ?? "",
          registrationNumber: store.registrationNumber ?? "",
          pickupAddress: {
            street: store.pickupAddress?.street ?? "",
            city: store.pickupAddress?.city ?? "",
            region: store.pickupAddress?.region ?? "",
            country: store.pickupAddress?.country ?? "CM",
          },
          deliveryRegions: store.deliveryRegions ?? [],
          deliveryFee: Number(store.deliveryFee ?? 0),
          freeDeliveryThreshold: store.freeDeliveryThreshold ?? null,
          estimatedDeliveryDays: Number(store.estimatedDeliveryDays ?? 3),
          deliveryInstructions: store.deliveryInstructions ?? "",
          payoutDetails: {
            beneficiaryName: store.payoutDetails?.beneficiaryName ?? "",
            phone: store.payoutDetails?.phone ?? "",
            operator: store.payoutDetails?.operator ?? "",
          },
          status: store.status ?? "draft",
        }
      : null,
    steps,
    currentStep: steps.currentStep,
    status: store?.status ?? "none",
    completed:
      steps.currentStep === 4 &&
      ["approved", "pending"].includes(String(store?.status ?? "")),
    supportedLanguages: LANGUAGES,
  };
}

async function loadOnboarding(userId: string) {
  const user = await User.findById(userId).lean();
  if (!user) throw new UnauthorizedError("User no longer exists");
  const store = await ownedStore(userId);
  return { user, store };
}

/* --------------------------------- GET ---------------------------------- */

export async function getSellerOnboarding(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!["customer", "seller", "admin"].includes(req.user?.role ?? "")) {
    throw new ForbiddenError("A store account is required.");
  }
  const { user, store } = await loadOnboarding(req.user!.id);
  res.json({ data: payloadFor(user, store) });
}

/* ------------------------------ account step ---------------------------- */

export async function saveSellerOnboardingAccount(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!req.user) throw new UnauthorizedError("Sign in to continue.");
  const name = clean(req.body?.name, 160);
  const countryCode = clean(req.body?.phone?.countryCode ?? "+237", 10) || "+237";
  const number = clean(req.body?.phone?.number ?? "", 30);
  const language = clean(req.body?.language, 5) || "en";
  const digits = number.replace(/\D/g, "");

  const errors: Record<string, string[] | undefined> = {
    name: name.length >= 2 ? undefined : ["Enter your full name."],
    phone: digits.length >= 6 && digits.length <= 15 ? undefined : ["Enter a valid phone number."],
    language: LANGUAGES.includes(language) ? undefined : ["Choose English or French."],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);

  const user: any = await User.findById(req.user.id);
  if (!user) throw new UnauthorizedError("User no longer exists.");
  user.name = name;
  if (!user.phone || typeof user.phone !== "object") user.phone = {};
  user.phone.countryCode = countryCode;
  user.phone.number = digits;
  user.phone.e164 = `${countryCode.replace(/\D/g, "") ? "+" : ""}${countryCode.replace(/\D/g, "")}${digits}`;
  user.preferences = { ...(user.preferences ?? {}), language };
  await user.save();

  const store = await ownedStore(req.user.id);
  res.json({ data: payloadFor(user.toObject(), store) });
}

/* ------------------------------- store step ----------------------------- */

export async function saveSellerOnboardingStore(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!req.user) throw new UnauthorizedError("Sign in to continue.");

  const businessName = clean(req.body?.businessName, 120);
  const legalName = clean(req.body?.legalName, 160);
  const phone = clean(req.body?.phone, 40);
  const email = clean(req.body?.email ?? req.user.email, 200).toLowerCase();
  const pickup = {
    street: clean(req.body?.pickupAddress?.street, 240),
    city: clean(req.body?.pickupAddress?.city, 100),
    region: clean(req.body?.pickupAddress?.region, 100),
    country: clean(req.body?.pickupAddress?.country ?? "CM", 2).toUpperCase(),
  };
  const deliveryRegions = Array.isArray(req.body?.deliveryRegions)
    ? Array.from(
        new Set<string>(
          req.body.deliveryRegions.map((value: unknown) => clean(value, 100)).filter(Boolean),
        ),
      )
    : [];
  const deliveryFee = Number(req.body?.deliveryFee ?? 0);
  const freeDeliveryThreshold =
    req.body?.freeDeliveryThreshold === "" || req.body?.freeDeliveryThreshold == null
      ? null
      : Number(req.body.freeDeliveryThreshold);
  const estimatedDeliveryDays = Number(req.body?.estimatedDeliveryDays ?? 3);
  const deliveryInstructions = clean(req.body?.deliveryInstructions, 1000);
  const website = clean(req.body?.website, 300) || null;
  const registrationNumber = clean(req.body?.registrationNumber, 100) || null;

  const errors: Record<string, string[] | undefined> = {
    businessName: businessName ? undefined : ["Store name is required."],
    legalName: legalName ? undefined : ["Legal business name is required."],
    phone: phone ? undefined : ["Store phone number is required."],
    email: validEmail(email) ? undefined : ["Enter a valid store email."],
    pickupAddress:
      pickup.street && pickup.city && pickup.region && pickup.country.length === 2
        ? undefined
        : ["Complete the pickup address."],
    deliveryRegions: deliveryRegions.length ? undefined : ["Add at least one delivery region."],
    deliveryFee:
      Number.isFinite(deliveryFee) && deliveryFee >= 0
        ? undefined
        : ["Delivery fee must be zero or greater."],
    freeDeliveryThreshold:
      freeDeliveryThreshold === null ||
      (Number.isFinite(freeDeliveryThreshold) && freeDeliveryThreshold >= 0)
        ? undefined
        : ["Free delivery threshold must be zero or greater."],
    estimatedDeliveryDays:
      Number.isFinite(estimatedDeliveryDays) &&
      estimatedDeliveryDays >= 1 &&
      estimatedDeliveryDays <= 90
        ? undefined
        : ["Estimated delivery days must be between 1 and 90."],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);

  let store: any = await Store.findOne({
    ownerUserId: new mongoose.Types.ObjectId(req.user.id),
  }).sort({ createdAt: 1 });
  if (!store) {
    store = await Store.create({
      ownerUserId: req.user.id,
      businessName,
      legalName,
      slug: makeSlug(businessName),
      email,
      status: "draft",
      submittedAt: new Date(),
    });
  }
  if (store.status === "suspended") {
    throw new AppError(
      "This store is suspended. Contact Novaorizon support before changing it.",
      403,
    );
  }

  store.businessName = businessName;
  store.legalName = legalName;
  store.email = email;
  store.phone = phone;
  store.website = website;
  store.registrationNumber = registrationNumber;
  store.pickupAddress = pickup;
  store.deliveryRegions = deliveryRegions;
  store.deliveryFee = deliveryFee;
  store.freeDeliveryThreshold = freeDeliveryThreshold;
  store.estimatedDeliveryDays = Math.round(estimatedDeliveryDays);
  store.deliveryInstructions = deliveryInstructions || null;
  await store.save();

  // Store shipping details are modeled as Carrier documents. Onboarding still
  // collects the initial delivery terms; mirror them into the store's default
  // carrier so storefronts/checkout can select and quote it immediately.
  const existingCarriers = await Carrier.find({ storeId: store._id })
    .select("_id name")
    .lean();
  const defaultCarrierName = "Standard delivery";
  const defaultCarrier = {
    name: defaultCarrierName,
    contact: phone || businessName || "Store",
    email,
    costWeight: 0,
    regionsServed: deliveryRegions.map((region) => ({
      region,
      basePrice: deliveryFee,
      averageDeliveryTime: `${Math.round(estimatedDeliveryDays)} day${Math.round(estimatedDeliveryDays) === 1 ? "" : "s"}`,
    })),
    freeDeliveryThreshold,
    deliveryInstructions: deliveryInstructions || null,
  };
  const existingDefault = existingCarriers.find(
    (carrier: any) => carrier.name === defaultCarrierName,
  );
  if (existingDefault) {
    await Carrier.updateOne(
      { _id: existingDefault._id },
      { $set: defaultCarrier },
    );
  } else if (existingCarriers.length === 0) {
    await Carrier.create({ storeId: store._id, ...defaultCarrier });
  }

  const user = await User.findById(req.user.id).lean();
  res.json({ data: payloadFor(user, store.toObject()) });
}

/* ------------------------------ payment step ---------------------------- */

export async function saveSellerOnboardingPayment(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!req.user) throw new UnauthorizedError("Sign in to continue.");

  const beneficiaryName = clean(req.body?.beneficiaryName, 160);
  const phone = normalizedPhone(req.body?.phone);
  const operator = clean(req.body?.operator, 40);

  const errors: Record<string, string[] | undefined> = {
    beneficiaryName: beneficiaryName ? undefined : ["Account holder name is required."],
    phone: phone
      ? undefined
      : ["Enter a Cameroon Mobile Money number, with or without the +237 prefix."],
    operator: PAYOUT_OPERATORS.includes(operator)
      ? undefined
      : ["Choose a supported Mobile Money operator."],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);

  const store: any = await Store.findOne({
    ownerUserId: new mongoose.Types.ObjectId(req.user.id),
  }).sort({ createdAt: 1 });
  if (!store) {
    throw new AppError("Complete the store step before adding payout details.", 400);
  }
  store.payoutDetails = {
    beneficiaryName,
    phone,
    operator,
    updatedAt: new Date(),
  };
  await store.save();

  const user = await User.findById(req.user.id).lean();
  res.json({ data: payloadFor(user, store.toObject()) });
}

/* -------------------------------- submit -------------------------------- */

export async function submitSellerOnboarding(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  if (!req.user) throw new UnauthorizedError("Sign in to continue.");
  if (req.user.role === "admin") {
    throw new ForbiddenError("Administrator accounts do not need seller onboarding.");
  }

  const { user, store } = await loadOnboarding(req.user.id);
  const steps = stepsFor(user, store);
  if (!steps.storeComplete || !steps.paymentComplete) {
    throw new ValidationError({
      onboarding: [
        "Complete the store and payment steps before submitting.",
      ],
    });
  }

  const doc: any = await Store.findById((store as any)._id);
  if (!doc) throw new AppError("Store not found.", 404);
  if (doc.status === "suspended") {
    throw new AppError("This store is suspended. Contact Novaorizon support.", 403);
  }
  doc.status = "approved";
  doc.setupCompletedAt = new Date();
  doc.submittedAt = doc.submittedAt ?? new Date();
  doc.statusNote = null;
  doc.statusHistory = doc.statusHistory ?? [];
  doc.statusHistory.push({
    status: "approved",
    changedBy: new mongoose.Types.ObjectId(req.user.id),
    at: new Date(),
    note: "Self-serve seller onboarding completed.",
  });
  await doc.save();

  const owner: any = await User.findById(req.user.id);
  if (!owner) throw new UnauthorizedError("User no longer exists.");
  if (owner.role === "customer") owner.role = "seller";
  await owner.save();

  let token: string | null = null;
  if (owner.role === "seller") {
    token = signToken({
      sub: String(owner._id),
      role: owner.role as AppRole,
      email: owner.email,
      name: owner.name ?? null,
      image: owner.image ?? null,
    });
    res.cookie(sessionCookieName(resolveAudience(req)), token, cookieOptions());
    req.user.role = "seller";
  }

  res.json({
    data: payloadFor(owner.toObject(), doc.toObject()),
    // Bearer-token clients (the mobile admin app) must replace their token so
    // the new seller role is effective immediately.
    token,
  });
}
