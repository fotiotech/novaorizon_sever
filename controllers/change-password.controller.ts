import type { Request, Response } from "express";
import User from "../models/User.js";
import { connection } from "../config/db.js";
import {
  AppError,
  UnauthorizedError,
  ValidationError,
} from "../middleware/error.middleware.js";
import { consumeRateLimit } from "../utils/rate-limit.js";

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

/**
 * POST /api/auth/change-password — verify the current password and replace it.
 * Authenticated users only; rate-limited per account.
 */
export async function changePassword(
  req: Request,
  res: Response,
): Promise<void> {
  const userId = req.user!.id;

  const limit = consumeRateLimit(
    `change-password:${userId}`,
    5,
    15 * 60 * 1000,
  );
  if (!limit.ok) {
    throw new AppError("Too many password change attempts. Try again later.", 429);
  }

  const currentPassword = String(req.body?.currentPassword ?? "");
  const newPassword = String(req.body?.newPassword ?? "");

  const errors: Record<string, string[] | undefined> = {
    currentPassword: currentPassword
      ? undefined
      : ["Current password is required"],
    newPassword: newPassword
      ? undefined
      : ["New password is required"],
  };
  if (Object.values(errors).some(Boolean)) throw new ValidationError(errors);
  if (
    newPassword.length < MIN_PASSWORD_LENGTH ||
    newPassword.length > MAX_PASSWORD_LENGTH
  ) {
    throw new ValidationError({
      newPassword: [
        `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
      ],
    });
  }
  if (newPassword === currentPassword) {
    throw new ValidationError({
      newPassword: ["Choose a password different from the current one"],
    });
  }

  await connection();
  const user = await User.findById(userId).select("+password");
  if (!user) throw new UnauthorizedError("User no longer exists");

  const matches = await user.matchPassword(currentPassword);
  if (!matches) {
    throw new UnauthorizedError("Current password is incorrect");
  }

  user.password = newPassword;
  await user.save();

  res.json({ success: true, message: "Password updated" });
}
