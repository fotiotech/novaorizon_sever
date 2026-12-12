import type { Request, Response, NextFunction } from "express";
import { verifyToken } from "../utils/jwt.js";
import { AppError, ForbiddenError, UnauthorizedError } from "./error.middleware.js";
import { readSessionToken, resolveAudience } from "../utils/auth-cookies.js";
import Store from "../models/Store.js";
import User from "../models/User.js";
import { connection } from "../config/db.js";

function readToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim() || null;
  // The app decides which cookie it owns via `x-auth-audience`.
  return readSessionToken(req, resolveAudience(req));
}

export function requireUser(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  let claims: ReturnType<typeof verifyToken>;
  try {
    const token = readToken(req);
    if (!token) return next(new UnauthorizedError());

    claims = verifyToken(token);
  } catch {
    return next(new UnauthorizedError("Invalid or expired token"));
  }

  // Deleted/deactivated accounts must lose access immediately, even while an
  // otherwise-valid bearer token is still unexpired. One indexed lookup per
  // authenticated request; this is the price of immediate revocation without a
  // session store.
  void (async () => {
    await connection();
    const account: any = await User.findById(claims.sub)
      .select("status deletedAt")
      .lean();
    if (!account || account.deletedAt || account.status !== "active") {
      next(new UnauthorizedError("This account is no longer active."));
      return;
    }
    req.user = {
      id: claims.sub,
      role: claims.role,
      email: claims.email ?? null,
      name: claims.name ?? null,
      image: claims.image ?? null,
    };
    next();
  })().catch(next);
}

/**
 * Populates `req.user` when a valid token is present, but does NOT
 * reject anonymous callers. A present-but-invalid token still throws
 * (401) — that's a real bug worth surfacing.
 *
 * Use on endpoints where the response varies based on auth state
 * (e.g. `/auth/signup` — public signup selected by app audience).
 */
export function optionalUser(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const token = readToken(req);
  if (!token) return next(); // no token, continue as anonymous

  try {
    const claims = verifyToken(token);
    req.user = {
      id: claims.sub,
      role: claims.role,
      email: claims.email ?? null,
      name: claims.name ?? null,
      image: claims.image ?? null,
    };
    next();
  } catch {
    next(new UnauthorizedError("Invalid or expired token"));
  }
}

/**
 * Like `optionalUser`, but a present-but-invalid token is ignored instead of
 * failing the request. Used by analytics so expired sessions don't drop events.
 */
export function tryUser(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const token = readToken(req);
  if (!token) return next();
  try {
    const claims = verifyToken(token);
    req.user = {
      id: claims.sub,
      role: claims.role,
      email: claims.email ?? null,
      name: claims.name ?? null,
      image: claims.image ?? null,
    };
  } catch {
    /* anonymous */
  }
  next();
}

export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  requireUser(req, res, (err) => {
    if (err) return next(err);
    if (req.user?.role !== "admin") return next(new ForbiddenError());
    next();
  });
}

export function requireSeller(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  requireUser(req, res, (err) => {
    if (err) return next(err);
    if (req.user?.role !== "seller")
      return next(new ForbiddenError());
    next();
  });
}

/** Seller setup is available to customers and sellers, never platform admins. */
export function requireStoreAccount(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  requireUser(req, res, (err) => {
    if (err) return next(err);
    if (!req.user || !["seller", "customer", "admin"].includes(req.user.role)) {
      return next(new ForbiddenError("A store account is required to manage stores."));
    }
    next();
  });
}

/**
 * Resolves the signed-in seller's active store and scopes seller operations
 * to that tenant.
 */
function requireSellerStoreAccess(allowSuspended: boolean) {
  return (req: Request, res: Response, next: NextFunction): void => {
    requireUser(req, res, (err) => {
      if (err) return next(err);
      void (async () => {
        if (!req.user || !["seller", "customer", "admin"].includes(req.user.role)) {
          next(new ForbiddenError("A store account is required to manage a store."));
          return;
        }
        await connection();
        const statusFilter: any = allowSuspended ? { $in: ["approved", "suspended"] } : "approved";
        const requestedStoreId = String(req.headers["x-seller-store-id"] ?? "").trim();
        let seller: any;
        if (requestedStoreId) {
          if (!/^[a-f\d]{24}$/i.test(requestedStoreId)) {
            next(new AppError("The selected store is invalid.", 400));
            return;
          }
          seller = await Store.findOne({
            _id: requestedStoreId,
            ownerUserId: req.user!.id,
            status: statusFilter,
          })
            .select("_id ownerUserId status")
            .lean();
        } else {
          const stores = await Store.find({
            ownerUserId: req.user!.id,
            status: statusFilter,
        })
          .select("_id ownerUserId status")
            .sort({ createdAt: 1 })
            .limit(2)
          .lean();
          if (stores.length > 1) {
            next(new AppError("Select a store before accessing seller data.", 409));
            return;
          }
          seller = stores[0];
        }
        if (!seller) {
          next(new ForbiddenError("An active seller account is required."));
          return;
        }
        // A store may have activated while the owner's existing token is still
        // valid. Sync the persisted seller role for this request.
        if (req.user?.role === "customer") {
          const account: any = await User.findById(req.user.id).select("role");
          if (account?.role === "customer") {
            account.role = "seller";
            await account.save();
          }
          if (account?.role === "seller") req.user.role = "seller";
        }
        if (req.user?.role !== "seller" && req.user?.role !== "admin") {
          next(new ForbiddenError());
          return;
        }
        req.seller = {
          id: String(seller._id),
          ownerUserId: String(seller.ownerUserId),
          status: seller.status,
        };
        next();
      })().catch(next);
    });
  };
}

export const requireActiveSeller = requireSellerStoreAccess(false);

/**
 * Shared catalog/content routes: platform admins use the global workspace,
 * or their selected owned store; sellers always use an active owned store.
 */
export function requireAdminOrSellerWorkspace(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  requireUser(req, res, (err) => {
    if (err) return next(err);
    if (req.user?.role === "admin") {
      const selectedStoreId = String(req.headers["x-seller-store-id"] ?? "").trim();
      if (!selectedStoreId) return next();
      return requireActiveSeller(req, res, next);
    }
    if (req.user?.role === "seller" || req.user?.role === "customer") {
      return requireActiveSeller(req, res, next);
    }
    return next(new ForbiddenError("A seller or admin workspace is required."));
  });
}

/** Existing orders remain accessible while a seller store is suspended. */
export const requireSellerStoreMember = requireSellerStoreAccess(true);
