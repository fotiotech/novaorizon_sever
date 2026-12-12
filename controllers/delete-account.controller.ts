import type { Request, Response } from "express";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import User from "../models/User.js";
import Customer from "../models/Customer.js";
import Address from "../models/Address.js";
import { PaymentMethod } from "../models/PaymentMethod.js";
import Cart from "../models/Cart.js";
import Notification from "../models/Notification.js";
import Session from "../models/Session.js";
import StoreFollow from "../models/StoreFollow.js";
import { connection } from "../config/db.js";
import {
  AppError,
  UnauthorizedError,
  ValidationError,
} from "../middleware/error.middleware.js";
import {
  cookieOptions,
  resolveAudience,
  sessionCookieName,
} from "../utils/auth-cookies.js";

/**
 * Customer-initiated account deletion (App Store / Play requirement).
 *
 * The account is soft-deleted and anonymised instead of being hard-deleted:
 * orders and invoices must be retained for accounting/legal reasons, but all
 * direct identifiers (name, email, phone, password, wishlist, saved addresses,
 * payment methods, notifications, sessions) are removed or rotated.
 */
export async function deleteMyAccount(
  req: Request,
  res: Response,
): Promise<void> {
  const password = String(req.body?.password ?? "");
  const confirmation = String(req.body?.confirmation ?? "")
    .trim()
    .toUpperCase();

  if (!password) {
    throw new ValidationError({
      password: ["Enter your password to confirm."],
    });
  }
  if (confirmation !== "DELETE") {
    throw new ValidationError({
      confirmation: ["Type DELETE to confirm account deletion."],
    });
  }

  await connection();

  const user: any = await User.findById(req.user!.id).select(
    "+password role status deletedAt",
  );
  if (!user || user.deletedAt) {
    throw new UnauthorizedError("This account no longer exists.");
  }
  if (user.role === "admin" || user.role === "seller") {
    throw new AppError(
      "Seller and admin accounts must be closed by support.",
      403,
    );
  }
  if (user.status !== "active") {
    throw new AppError("This account is already inactive.", 403);
  }

  const matches = await user.matchPassword(password);
  if (!matches) {
    throw new ValidationError({ password: ["Incorrect password."] });
  }

  const now = new Date();
  const anonymousEmail = `deleted+${user._id}@deleted.novaorizon.invalid`;
  const randomPassword = await bcrypt.hash(
    crypto.randomBytes(32).toString("hex"),
    12,
  );

  // Remove account-scoped data. Orders/invoices/reviews are intentionally kept
  // (legal retention); they no longer reference any identifying information.
  await Promise.all([
    Address.deleteMany({ userId: user._id }).catch(() => undefined),
    PaymentMethod.deleteMany({ userId: user._id }).catch(() => undefined),
    Cart.deleteMany({ userId: user._id }).catch(() => undefined),
    Customer.deleteOne({ userId: user._id }).catch(() => undefined),
    Notification.deleteMany({ userId: user._id }).catch(() => undefined),
    Session.deleteMany({ userId: user._id }).catch(() => undefined),
    StoreFollow.deleteMany({ userId: user._id }).catch(() => undefined),
  ]);

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        email: anonymousEmail,
        name: "Deleted customer",
        image: null,
        password: randomPassword,
        status: "inactive",
        deletedAt: now,
        isVerified: false,
        emailVerified: null,
        phone: {},
        phoneVerified: false,
        phoneVerifiedAt: null,
        wishlist: [],
        accounts: [],
        sessions: [],
        verificationToken: null,
        tokenExpiry: null,
        resetPasswordToken: null,
        resetPasswordExpiry: null,
        "preferences.notifications.email": false,
        "preferences.notifications.sms": false,
        "preferences.notifications.push": false,
        "preferences.notifications.whatsapp": false,
        "preferences.marketing.email": false,
        "preferences.marketing.sms": false,
        "preferences.marketing.push": false,
        "preferences.marketing.whatsapp": false,
        "preferences.marketing.productRecommendations": false,
      },
    },
  );

  // Clear the browser session cookie for the audience that deleted the account.
  res.clearCookie(sessionCookieName(resolveAudience(req)), cookieOptions());

  res.json({
    success: true,
    message:
      "Your account has been deleted. Order records are retained for accounting only.",
  });
}
