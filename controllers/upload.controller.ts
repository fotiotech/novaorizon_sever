import type { Request, Response } from "express";
import multer from "multer";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { v4 as uuidv4 } from "uuid";
import { env } from "../config/env.js";
import { ValidationError } from "../middleware/error.middleware.js";
import { deleteS3Object, s3Credentials } from "../utils/s3.js";

/**
 * `memoryStorage` — file lives in RAM, we upload directly to S3.
 * On Vercel, memory is capped (typically 1 GB) and request bodies are
 * capped (4.5 MB Hobby / 10 MB Pro). Larger files need presigned URLs.
 */
export const uploadSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
}).single("file");

const avatarMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);
function detectedAvatarMimeType(file: Express.Multer.File): string | null {
  const bytes = file.buffer;
  if (
    file.mimetype === "image/jpeg" &&
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    file.mimetype === "image/png" &&
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return "image/png";
  }
  if (
    file.mimetype === "image/webp" &&
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export const uploadAvatarSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (!avatarMimeTypes.has(file.mimetype)) {
      callback(
        new ValidationError({
          file: ["Choose a JPEG, PNG, or WebP image no larger than 2 MB"],
        }),
      );
      return;
    }
    callback(null, true);
  },
}).single("file");

let _s3Client: S3Client | null = null;
function getS3Client(): S3Client {
  if (!_s3Client) {
    _s3Client = new S3Client({
      region: env.awsRegion,
      credentials: s3Credentials(),
    });
  }
  return _s3Client;
}

/**
 * Reduce a user-supplied path fragment to a safe S3 key prefix segment.
 * - splits on / or \,
 * - drops "." and "..",
 * - strips anything outside [A-Za-z0-9_-],
 * - re-joins surviving non-empty segments with "/".
 *
 * `"categories/../../etc"` → `"categories/etc"`
 * `"ABC/../passwd"`        → `"ABC/passwd"`
 * `" products "`           → `"products"`
 */
function sanitizeSegment(input: string | undefined): string {
  if (!input) return "";
  return input
    .split(/[/\\]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .map((seg) => seg.replace(/[^A-Za-z0-9_-]/g, ""))
    .filter(Boolean)
    .join("/");
}

/** Reduce `originalname` to a safe basename with the extension preserved. */
function sanitizeFilename(name: string | undefined): string {
  if (!name) return "file";
  const base = name.split(/[/\\]/).pop() || "file";
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned || "file";
}

export async function uploadToS3(req: Request, res: Response): Promise<void> {
  if (!req.file) throw new ValidationError({ file: ["No file provided"] });
  if (!env.awsBucketName || !env.awsRegion) {
    throw new ValidationError({ _form: ["S3 is not configured"] });
  }

  const file = req.file;

  // Both fields are optional; multer places non-file form fields on req.body.
  const instanceId = sanitizeSegment(String(req.body?.instanceId ?? ""));
  const subfolder = sanitizeSegment(String(req.body?.subfolder ?? ""));
  const filename = sanitizeFilename(file.originalname);

  // {instanceId}/{subfolder}/uploads/{uuid}-{filename}
  // Missing segments are dropped entirely.
  const prefix = [instanceId, subfolder].filter(Boolean).join("/");
  const fileKey = `${prefix ? `${prefix}/` : ""}uploads/${uuidv4()}-${filename}`;

  try {
    await getS3Client().send(
      new PutObjectCommand({
        Bucket: env.awsBucketName,
        Key: fileKey,
        Body: file.buffer,
        ContentType: file.mimetype,
        // Uploaded assets are content-addressed (uuid filename), so they can be
        // cached forever. Required for the Next image optimizer to work well.
        CacheControl: "public, max-age=31536000, immutable",
        ...(env.awsObjectAcl ? { ACL: env.awsObjectAcl as any } : {}),
      }),
    );

    const base = env.awsPublicBaseUrl?.trim().replace(/\/$/, "");
    const url = base
      ? `${base}/${fileKey}`
      : `https://${env.awsBucketName}.s3.${env.awsRegion}.amazonaws.com/${fileKey}`;

    res.status(201).json({ success: true, data: { fileKey, url } });
  } catch (err) {
    console.error("[upload] S3 failed:", err);
    throw new Error("Failed to upload file");
  }
}

/** Authenticated customers can upload only their own small profile avatar. */
export async function uploadUserAvatar(
  req: Request,
  res: Response,
): Promise<void> {
  if (!req.file) throw new ValidationError({ file: ["No image provided"] });
  if (!env.awsBucketName || !env.awsRegion) {
    throw new ValidationError({ _form: ["S3 is not configured"] });
  }

  const file = req.file;
  const contentType = detectedAvatarMimeType(file);
  if (!contentType) {
    throw new ValidationError({
      file: ["Choose a JPEG, PNG, or WebP image no larger than 2 MB"],
    });
  }

  const userId = sanitizeSegment(req.user!.id);
  const filename = sanitizeFilename(file.originalname);
  const fileKey = `users/${userId}/avatars/${uuidv4()}-${filename}`;

  try {
    await getS3Client().send(
      new PutObjectCommand({
        Bucket: env.awsBucketName,
        Key: fileKey,
        Body: file.buffer,
        ContentType: contentType,
        CacheControl: "public, max-age=31536000, immutable",
        ...(env.awsObjectAcl ? { ACL: env.awsObjectAcl as any } : {}),
      }),
    );

    const base = env.awsPublicBaseUrl?.trim().replace(/\/$/, "");
    const url = base
      ? `${base}/${fileKey}`
      : `https://${env.awsBucketName}.s3.${env.awsRegion}.amazonaws.com/${fileKey}`;

    res.status(201).json({ success: true, data: { fileKey, url } });
  } catch (err) {
    console.error("[avatar upload] S3 failed:", err);
    throw new Error("Failed to upload profile photo");
  }
}
/* --------------------------- delete one object --------------------------- */

/**
 * DELETE /api/upload/s3?key=<key|url>
 *
 * Generic cleanup used by the admin UI when an upload is replaced or a form
 * is abandoned. Accepts an S3 key or a full object URL.
 */
export async function deleteS3Upload(
  req: Request,
  res: Response,
): Promise<void> {
  const key = String(req.query.key ?? req.body?.key ?? "").trim();
  if (!key) throw new ValidationError({ key: ["key is required"] });

  await deleteS3Object(key);
  res.json({ success: true });
}
