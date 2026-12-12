import { Router } from "express";
import {
  createCollection,
  deleteCollection,
  deleteCollectionImage,
  fetchAvailableItems,
  fetchReferenceOptions,
  getAllCollections,
  getCollectionOptions,
  getCollectionById,
  getResolvedCollections,
  updateCollection,
} from "../controllers/collection.controller.js";
import { requireAdminOrSellerWorkspace } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const collectionRouter = Router();
collectionRouter.use(requireAdminOrSellerWorkspace);

collectionRouter.get("/", asyncHandler(getAllCollections));
collectionRouter.get("/options", asyncHandler(getCollectionOptions));
collectionRouter.post("/", asyncHandler(createCollection));
collectionRouter.get("/resolved", asyncHandler(getResolvedCollections));
collectionRouter.get("/available-items", asyncHandler(fetchAvailableItems));
collectionRouter.get(
  "/ref-options/:refType",
  asyncHandler(fetchReferenceOptions),
);
collectionRouter.get("/:id", asyncHandler(getCollectionById));
collectionRouter.patch("/:id", asyncHandler(updateCollection));
collectionRouter.delete("/:id", asyncHandler(deleteCollection));
collectionRouter.delete("/:id/image", asyncHandler(deleteCollectionImage));
