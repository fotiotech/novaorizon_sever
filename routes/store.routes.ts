import { Router } from "express";
import {
  followStore,
  getPublicStore,
  unfollowStore,
  upsertStoreReview,
} from "../controllers/store.controller.js";
import { optionalUser, requireUser } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const storeRouter = Router();

storeRouter.get("/:slug", optionalUser, asyncHandler(getPublicStore));
storeRouter.post("/:storeId/follow", requireUser, asyncHandler(followStore));
storeRouter.delete("/:storeId/follow", requireUser, asyncHandler(unfollowStore));
storeRouter.post("/:storeId/reviews", requireUser, asyncHandler(upsertStoreReview));
