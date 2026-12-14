import { Router } from "express";
import {
  createCustomerGroup,
  deleteCustomerGroup,
  listCustomerGroups,
  updateCustomerGroup,
} from "../controllers/customer-group.controller.js";
import { requireAdmin } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const customerGroupRouter = Router();
customerGroupRouter.use(requireAdmin);

customerGroupRouter.get("/", asyncHandler(listCustomerGroups));
customerGroupRouter.post("/", asyncHandler(createCustomerGroup));
customerGroupRouter.patch("/:id", asyncHandler(updateCustomerGroup));
customerGroupRouter.delete("/:id", asyncHandler(deleteCustomerGroup));
