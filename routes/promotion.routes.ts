import { Router } from "express";
import {
  createPromotion,
  deletePromotion,
  getPromotion,
  getPromotionOptions,
  previewPromotionRules,
  listPromotions,
  updatePromotion,
} from "../controllers/promotion.controller.js";
import { requireAdminOrSellerWorkspace } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const promotionRouter = Router();
promotionRouter.use(requireAdminOrSellerWorkspace);

promotionRouter.get("/", asyncHandler(listPromotions));
promotionRouter.post("/", asyncHandler(createPromotion));
promotionRouter.get("/options", asyncHandler(getPromotionOptions));
promotionRouter.post("/preview", asyncHandler(previewPromotionRules));
promotionRouter.get("/:id", asyncHandler(getPromotion));
promotionRouter.patch("/:id", asyncHandler(updatePromotion));
promotionRouter.delete("/:id", asyncHandler(deletePromotion));
