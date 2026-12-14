import type { Request, Response } from "express";
import crypto from "node:crypto";
import User from "../models/User.js";
import Customer from "../models/Customer.js";
import Store from "../models/Store.js";
import { connection } from "../config/db.js";
import { env } from "../config/env.js";
import {
  AppError,
  UnauthorizedError,
  ValidationError,
} from "../middleware/error.middleware.js";
import {
  SellerSignupSchema,
  SigninSchema,
  SignupSchema,
} from "../schemas/auth.schema.js";
import { sendEmail } from "../utils/messaging/providers.js";
import { signToken } from "../utils/jwt.js";
import { consumeRateLimit, getClientIp } from "../utils/rate-limit.js";
import type { AppRole } from "../types/auth.js";
import {
  cookieOptions,
  resolveAudience,
  sessionCookieName,
} from "../utils/auth-cookies.js";

/* ------------------------------ Login ----------------------------------- */

export async function login(req: Request, res: Response): Promise<void> {
  const parsed = SigninSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new ValidationError(parsed.error.flatten().fieldErrors as any);
  }
  const { email, password } = parsed.data;

  const ip = getClientIp(req as any);
  const limit = consumeRateLimit(`login:${ip}:${email}`, 5, 15 * 60 * 1000);
  if (!limit.ok) {
    throw new AppError("Too many sign-in attempts. Try again later.", 429);
  }

  await connection();

  const user = await User.findOne({ email }).select("+password");
  if (!user) throw new UnauthorizedError("Invalid credentials");

  const ok = await user.matchPassword(password);
  if (!ok) throw new UnauthorizedError("Invalid credentials");

  if (user.status !== "active") {
    throw new AppError("Account is not active.", 403);
  }

  await User.updateOne(
    { _id: user._id },
    { $set: { lastLoginAt: new Date() }, $inc: { loginCount: 1 } },
  );

  const token = signToken(
    {
      sub: user._id.toString(),
      role: user.role as AppRole,
      email: user.email,
      name: user.name ?? null,
      image: user.image ?? null,
    },
    env.jwtExpiresIn as Parameters<typeof signToken>[1],
  );

  // Browser path: httpOnly cookie, scoped to this app's audience so an admin
  // login cannot replace the storefront session.
  res.cookie(sessionCookieName(resolveAudience(req)), token, cookieOptions());
  // API path: token in the body for `Authorization: Bearer …` consumers.
  res.json({
    data: {
      token,
      user: {
        id: user._id.toString(),
        name: user.name ?? null,
        email: user.email,
        role: user.role,
        image: user.image ?? null,
      },
    },
  });
}

/* ------------------------------ Logout ---------------------------------- */

export async function logout(req: Request, res: Response): Promise<void> {
  // Only clear the session for the app that asked; the other app's session
  // stays intact. clearCookie needs the same path/domain as the original.
  const cookieName = sessionCookieName(resolveAudience(req));
  const options = cookieOptions();
  res.clearCookie(cookieName, options);

  // Also clear a host-only cookie in case COOKIE_DOMAIN was added or changed
  // after the browser received its original session cookie.
  if (options.domain) {
    res.clearCookie(cookieName, { ...options, domain: undefined });
  }
  res.json({ success: true });
}

/* ---------------------------- Current user ------------------------------ */

export async function me(req: Request, res: Response): Promise<void> {
  await connection();
  const user = await User.findById(req.user!.id)
    .select("name email image role status preferences")
    .lean();
  if (!user) throw new UnauthorizedError("User no longer exists");
  res.json({ data: user });
}

/* ------------------------ Unified signup -------------------------------- */

export async function signup(req: Request, res: Response): Promise<void> {
  const audience = resolveAudience(req);
  const isSellerSignup = audience === "admin";

  if (req.user) {
    throw new AppError(
      "You already have an account. Sign in and create a store from your workspace.",
      409,
    );
  }

  // The storefront creates customers; the admin portal and admin app create
  // sellers. Role is inferred from the app audience, never selected by the user.
  let name: string;
  let email: string;
  let password: string;
  let businessName: string | undefined;
  let phoneInput:
    | { countryCode?: string; number: string }
    | string
    | undefined;
  if (isSellerSignup) {
    const parsed = SellerSignupSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.flatten().fieldErrors as any);
    }
    ({ name, email, password, businessName, phone: phoneInput } = parsed.data);
  } else {
    const parsed = SignupSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.flatten().fieldErrors as any);
    }
    ({ name, email, password } = parsed.data);
  }
  const role: AppRole = isSellerSignup ? "seller" : "customer";

  // 5 registrations per hour per IP for either public signup flow.
  const ip = getClientIp(req as any);
  const limit = consumeRateLimit(
    `signup:${role}:${ip}`,
    5,
    60 * 60 * 1000,
  );
  if (!limit.ok) {
    throw new AppError("Too many registration attempts. Try again later.", 429);
  }

  await connection();

  const existing = await User.findOne({ email }).select("_id").lean();
  if (existing) {
    throw new AppError(
      isSellerSignup
        ? "Email is already registered. Sign in to add a store."
        : "Email is already registered.",
      409,
    );
  }

  const verificationToken = crypto.randomBytes(32).toString("hex");
  const tokenExpiry = new Date(Date.now() + 24 * 3_600_000);

  // Seller signup collects the account phone up front; onboarding then only
  // needs store details and payout details.
  let phone:
    | { countryCode: string; number: string; e164: string }
    | undefined;
  if (isSellerSignup && phoneInput) {
    const countryCodeRaw =
      typeof phoneInput === "string" ? "+237" : phoneInput.countryCode ?? "+237";
    const numberRaw =
      typeof phoneInput === "string" ? phoneInput : phoneInput.number;
    const countryDigits = countryCodeRaw.replace(/\D/g, "") || "237";
    let digits = String(numberRaw ?? "").replace(/\D/g, "");
    if (digits.startsWith(countryDigits)) {
      digits = digits.slice(countryDigits.length);
    }
    if (digits.length >= 6 && digits.length <= 15) {
      phone = {
        countryCode: `+${countryDigits}`,
        number: digits,
        e164: `+${countryDigits}${digits}`,
      };
    }
  }

  const user = await new User({
    name,
    email,
    password,
    ...(phone ? { phone } : {}),
    isVerified: false,
    emailVerified: null,
    status: "active",
    verificationToken,
    tokenExpiry,
    role,
    profileCompleted: false,
  }).save();

  let store: any;
  if (isSellerSignup && businessName) {
    try {
      const storeSlug =
        businessName
          .normalize("NFKD")
          .replace(/\p{M}/gu, "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 70) || "store";
      store = await Store.create({
        ownerUserId: user._id,
        businessName,
        slug: `${storeSlug}-${crypto.randomBytes(3).toString("hex")}`,
        email,
        status: "draft",
        setupCompletedAt: null,
        deliveryFee: 0,
        deliveryRegions: [],
        estimatedDeliveryDays: 3,
        statusHistory: [],
      } as any);
    } catch (error) {
      await User.deleteOne({ _id: user._id });
      throw error;
    }
  }

  if (!isSellerSignup) {
    const parts = name.split(/\s+/).filter(Boolean);
    try {
      await Customer.updateOne(
        { userId: user._id },
        {
          $setOnInsert: {
            userId: user._id,
            billingAddress: {
              firstName: parts[0] ?? "Customer",
              lastName: parts.slice(1).join(" ") || "Customer",
              email,
            },
          },
        },
        { upsert: true },
      );
    } catch (error) {
      console.error("[signup] customer profile creation failed", error);
    }
  }

  const verificationBase = isSellerSignup ? env.adminUrl : env.frontendUrl;
  const verificationPath = isSellerSignup ? "/auth/verify" : "/verify";
  const verificationUrl = `${verificationBase.replace(/\/$/, "")}${verificationPath}?token=${verificationToken}`;
  try {
    await sendEmail({
      to: email,
      subject: isSellerSignup
        ? "Verify your Novaorizon seller account"
        : "Verify your Novaorizon email",
      html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto"><h2>Welcome to Novaorizon</h2><p>Confirm your email address to finish setting up your ${isSellerSignup ? "seller account" : "account"}.</p><p><a href="${verificationUrl}" style="display:inline-block;padding:12px 18px;background:#111;color:#fff;border-radius:8px;text-decoration:none">Verify email</a></p><p style="color:#666;font-size:12px">This link expires in 24 hours. If you did not create this account, ignore this email.</p></div>`,
      text: `Verify your email: ${verificationUrl}`,
    });
  } catch (error) {
    console.error(`[signup:${role}] verification email failed`, error);
  }

  const token = signToken(
    {
      sub: user._id.toString(),
      role,
      email: user.email,
      name: user.name ?? null,
      image: user.image ?? null,
    },
    env.jwtExpiresIn as Parameters<typeof signToken>[1],
  );

  res.cookie(sessionCookieName(audience), token, cookieOptions());
  res.status(201).json({
    success: true,
    message: isSellerSignup
      ? "Account created. Complete your store details and verify your email to start selling."
      : "Account created. Check your email to verify your address; you can browse now.",
    data: {
      token,
      user: {
        id: user._id.toString(),
        name: user.name ?? null,
        email: user.email,
        role,
        image: user.image ?? null,
      },
      ...(store ? { store: store.toJSON(), verificationPending: true } : {}),
    },
  });
}
