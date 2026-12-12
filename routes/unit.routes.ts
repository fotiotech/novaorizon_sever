import { Router } from "express";
import {
  createUnit,
  deleteUnit,
  getUnits,
  updateUnit,
} from "../controllers/unit.controller.js";
import {
  requireAdmin,
  requireStoreAccount,
} from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const unitRouter = Router();

// Units are shared catalogue reference data. Both the admin product form and
// seller listings need to read them, so reads are open to any store account
// while unit management stays admin-only.
unitRouter.get("/", requireStoreAccount, asyncHandler(getUnits));

unitRouter.use(requireAdmin);

unitRouter.post("/", asyncHandler(createUnit));
unitRouter.patch("/:id", asyncHandler(updateUnit));
unitRouter.delete("/:id", asyncHandler(deleteUnit));
