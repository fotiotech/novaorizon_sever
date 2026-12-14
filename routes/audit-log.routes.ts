import { Router } from "express";
import {
  getAuditFacets,
  listAuditLogs,
} from "../controllers/audit-log.controller.js";
import { requireAdmin } from "../middleware/auth.middleware.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const auditLogRouter = Router();
auditLogRouter.use(requireAdmin);

auditLogRouter.get("/", asyncHandler(listAuditLogs));
auditLogRouter.get("/facets", asyncHandler(getAuditFacets));
