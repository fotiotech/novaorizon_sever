import { Router } from "express";
import {
  deleteS3Upload,
  uploadSingle,
  uploadToS3,
  uploadAvatarSingle,
  uploadUserAvatar,
} from "../controllers/upload.controller.js";
import { requireActiveSeller, requireAdmin, requireUser } from "../middleware/auth.middleware.js";
import { ForbiddenError } from "../middleware/error.middleware.js";
import type { Request, Response, NextFunction } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";

export const uploadRouter = Router();

function requireCatalogMediaAccess(req: Request, res: Response, next: NextFunction): void {
  requireUser(req, res, (error) => {
    if (error) return next(error);
    if (req.user?.role === "admin") return next();
    if (req.user?.role === "seller" || req.user?.role === "customer") return requireActiveSeller(req, res, next);
    return next(new ForbiddenError("Only admins and active sellers can upload catalog images."));
  });
}

// Check catalog media access before multer buffers the file into memory.
uploadRouter.post("/s3", requireCatalogMediaAccess, uploadSingle, asyncHandler(uploadToS3));
uploadRouter.delete("/s3", requireAdmin, asyncHandler(deleteS3Upload));
uploadRouter.post(
  "/avatar",
  requireUser,
  uploadAvatarSingle,
  asyncHandler(uploadUserAvatar),
);
