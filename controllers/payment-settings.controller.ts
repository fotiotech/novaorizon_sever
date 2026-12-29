import type { Request, Response } from "express";
import PaymentSettings from "../models/PaymentSettings.js";
import { connection } from "../config/db.js";
import { ValidationError } from "../middleware/error.middleware.js";
import {
  isMonetbilPaymentConfigured,
  isMonetbilPayoutConfigured,
  MONETBIL_OPERATORS,
} from "../utils/monetbil.js";
import { normalizePaymentSettingsDefaultMethod } from "../utils/payment-policy.js";

const KEY = "payment";

const emptyProvider = () => ({
  enabled: false,
  merchantName: "",
  merchantCode: "",
  clientId: "",
  clientSecret: "",
  subscriptionKey: "",
  ussdCode: "",
  environment: "sandbox" as const,
  instructions: "",
});

const DEFAULTS = {
  cardPayment: {
    enabled: false,
    provider: "none" as const,
    publicKey: "",
    secretKey: "",
    environment: "sandbox" as const,
  },
  bankTransfer: {
    enabled: false,
    bankName: "",
    accountName: "",
    accountNumber: "",
    swift: "",
    instructions: "",
  },
  mobileMoney: {
    enabled: true,
    mtm: emptyProvider(),
    orange: emptyProvider(),
    wave: emptyProvider(),
    moov: emptyProvider(),
  },
  currency: "XAF",
  currencySymbol: "CFA",
  defaultMethod: "mobile_money" as const,
  testMode: true,
};

function monetbilStatus() {
  return {
    monetbilReady: isMonetbilPaymentConfigured(),
    monetbilPayoutReady: isMonetbilPayoutConfigured(),
    monetbilOperators: [...MONETBIL_OPERATORS],
  };
}

function serializeProvider(p: any) {
  const base = emptyProvider();
  if (!p) return base;
  return {
    enabled: !!p.enabled,
    merchantName: p.merchantName ?? "",
    merchantCode: p.merchantCode ?? "",
    clientId: p.clientId ?? "",
    // Never return the secret from JSON responses.
    clientSecret: "",
    subscriptionKey: "",
    ussdCode: p.ussdCode ?? "",
    environment: p.environment === "production" ? "production" : "sandbox",
    instructions: p.instructions ?? "",
  };
}

function serialize(doc: any) {
  if (!doc) return { ...DEFAULTS, ...monetbilStatus() };
  const o = typeof doc.toObject === "function" ? doc.toObject() : doc;
  return {
    cardPayment: {
      enabled: !!o.cardPayment?.enabled,
      provider: o.cardPayment?.provider ?? "none",
      publicKey: o.cardPayment?.publicKey ?? "",
      secretKey: "", // never return
      environment:
        o.cardPayment?.environment === "production" ? "production" : "sandbox",
    },
    bankTransfer: {
      enabled: !!o.bankTransfer?.enabled,
      bankName: o.bankTransfer?.bankName ?? "",
      accountName: o.bankTransfer?.accountName ?? "",
      accountNumber: o.bankTransfer?.accountNumber ?? "",
      swift: o.bankTransfer?.swift ?? "",
      instructions: o.bankTransfer?.instructions ?? "",
    },
    mobileMoney: {
      // Monetbil mobile money is always available at checkout once the server
      // is configured; the legacy provider cards are retained for reporting.
      enabled: true,
      mtm: serializeProvider(o.mobileMoney?.mtm),
      orange: serializeProvider(o.mobileMoney?.orange),
      wave: serializeProvider(o.mobileMoney?.wave),
      moov: serializeProvider(o.mobileMoney?.moov),
    },
    currency: o.currency ?? "XAF",
    currencySymbol: o.currencySymbol ?? "CFA",
    defaultMethod: normalizePaymentSettingsDefaultMethod(o.defaultMethod),
    testMode: !!o.testMode,
    ...monetbilStatus(),
  };
}

function providerPatch(input: any) {
  return {
    enabled: !!input?.enabled,
    merchantName: String(input?.merchantName ?? "").trim(),
    merchantCode: String(input?.merchantCode ?? "").trim(),
    clientId: String(input?.clientId ?? "").trim(),
    clientSecret: String(input?.clientSecret ?? "").trim(),
    subscriptionKey: String(input?.subscriptionKey ?? "").trim(),
    ussdCode: String(input?.ussdCode ?? "").trim(),
    environment: input?.environment === "production" ? "production" : "sandbox",
    instructions: String(input?.instructions ?? "").trim(),
  };
}

export async function getPaymentSettings(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const doc = await PaymentSettings.findOne({ key: KEY }).lean();
  res.json({ data: serialize(doc) });
}

export async function updatePaymentSettings(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const input = req.body ?? {};
  const patch: Record<string, any> = {};

  if (input.cashOnDelivery !== undefined) {
    throw new ValidationError({
      cashOnDelivery: [
        "Cash on delivery has been removed. Mobile money (Monetbil) is the only checkout payment method.",
      ],
    });
  }
  if (input.cardPayment) {
    const c = input.cardPayment;
    patch.cardPayment = {
      enabled: !!c.enabled,
      provider: ["stripe", "paystack", "flutterwave", "none"].includes(
        c.provider,
      )
        ? c.provider
        : "none",
      publicKey: String(c.publicKey ?? "").trim(),
      secretKey: String(c.secretKey ?? "").trim(),
      environment: c.environment === "production" ? "production" : "sandbox",
    };
  }
  if (input.bankTransfer) {
    const b = input.bankTransfer;
    patch.bankTransfer = {
      enabled: !!b.enabled,
      bankName: String(b.bankName ?? "").trim(),
      accountName: String(b.accountName ?? "").trim(),
      accountNumber: String(b.accountNumber ?? "").trim(),
      swift: String(b.swift ?? "").trim(),
      instructions: String(b.instructions ?? "").trim(),
    };
  }
  if (input.mobileMoney) {
    const m = input.mobileMoney;
    patch.mobileMoney = {
      // Mobile money cannot be disabled: Monetbil is the checkout payment path.
      enabled: true,
      mtm: providerPatch(m.mtm),
      orange: providerPatch(m.orange),
      wave: providerPatch(m.wave),
      moov: providerPatch(m.moov),
    };
  }
  if (input.currency !== undefined) {
    patch.currency = String(input.currency ?? "XAF")
      .trim()
      .toUpperCase();
  }
  if (input.currencySymbol !== undefined) {
    patch.currencySymbol = String(input.currencySymbol ?? "CFA").trim();
  }
  if (input.defaultMethod !== undefined) {
    patch.defaultMethod = normalizePaymentSettingsDefaultMethod(input.defaultMethod);
  }
  if (input.testMode !== undefined) patch.testMode = !!input.testMode;

  // Avoid conflicting $set paths when a full mobileMoney object is patched.
  if (!patch.mobileMoney) patch["mobileMoney.enabled"] = true;
  const updated = await PaymentSettings.findOneAndUpdate(
    { key: KEY },
    {
      $set: patch,
      $setOnInsert: { key: KEY },
    },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
  ).lean();

  res.json({ success: true, data: serialize(updated) });
}
