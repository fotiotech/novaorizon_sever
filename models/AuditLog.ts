import mongoose, { Schema, Types, Model, HydratedDocument } from "mongoose";

/** Append-only audit trail for privileged admin actions. */

export interface IAuditLog {
  actorId?: Types.ObjectId | null;
  actorName?: string | null;
  actorRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  metadata?: Record<string, unknown> | null;
  createdAt: Date;
}

export type AuditLogModel = Model<IAuditLog>;
export type AuditLogDoc = HydratedDocument<IAuditLog>;

const AuditLogSchema = new Schema<IAuditLog, AuditLogModel>(
  {
    actorId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    actorName: { type: String, default: null, trim: true },
    actorRole: { type: String, default: null, trim: true },
    action: { type: String, required: true, trim: true, index: true },
    entityType: { type: String, required: true, trim: true, index: true },
    entityId: { type: String, default: null, trim: true },
    summary: { type: String, required: true, trim: true, maxlength: 500 },
    metadata: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: false },
);

AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ entityType: 1, entityId: 1, createdAt: -1 });

const AuditLog: AuditLogModel =
  (mongoose.models.AuditLog as AuditLogModel | undefined) ??
  (mongoose.model("AuditLog", AuditLogSchema) as unknown as AuditLogModel);

export { AuditLog };
export default AuditLog;
