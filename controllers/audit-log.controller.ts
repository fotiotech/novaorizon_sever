import type { Request, Response } from "express";
import AuditLog from "../models/AuditLog.js";
import { connection } from "../config/db.js";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** GET /api/audit-logs — admin audit trail with filters. */
export async function listAuditLogs(req: Request, res: Response): Promise<void> {
  await connection();

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 30));
  const skip = (page - 1) * limit;
  const action = String(req.query.action ?? "").trim();
  const entityType = String(req.query.entityType ?? "").trim();
  const search = String(req.query.search ?? "").trim();

  const query: Record<string, any> = {};
  if (action && action !== "all") query.action = action;
  if (entityType && entityType !== "all") query.entityType = entityType;
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    query.$or = [
      { summary: re },
      { actorName: re },
      { entityId: re },
      { action: re },
    ];
  }

  const [logs, total] = await Promise.all([
    AuditLog.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    AuditLog.countDocuments(query),
  ]);

  res.json({
    data: {
      logs: JSON.parse(JSON.stringify(logs)),
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
    },
  });
}

/** GET /api/audit-logs/facets — actions/entity types present in the log. */
export async function getAuditFacets(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const [actions, entityTypes] = await Promise.all([
    AuditLog.distinct("action"),
    AuditLog.distinct("entityType"),
  ]);
  res.json({
    data: {
      actions: (actions as string[]).filter(Boolean).sort(),
      entityTypes: (entityTypes as string[]).filter(Boolean).sort(),
    },
  });
}
