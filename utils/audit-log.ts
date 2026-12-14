import type { Request } from "express";
import AuditLog from "../models/AuditLog.js";
import { connection } from "../config/db.js";

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  metadata?: Record<string, unknown> | null;
}

/**
 * Best-effort audit recording. Privileged actions must never fail because the
 * audit write failed, so errors are logged and swallowed.
 */
export async function recordAudit(
  req: Request,
  entry: AuditEntry,
): Promise<void> {
  try {
    await connection();
    const actor: any = (req as any).user ?? null;
    await AuditLog.create({
      actorId: actor?.id ?? null,
      actorName: actor?.name ?? actor?.email ?? null,
      actorRole: actor?.role ?? null,
      action: entry.action.slice(0, 120),
      entityType: entry.entityType.slice(0, 80),
      entityId: entry.entityId == null ? null : String(entry.entityId).slice(0, 120),
      summary: entry.summary.slice(0, 500),
      metadata: entry.metadata ?? null,
    });
  } catch (error) {
    console.error("[audit-log] failed to record entry:", error);
  }
}
