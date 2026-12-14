import type { Request, Response } from "express";
import mongoose from "mongoose";
import CustomerGroup from "../models/CustomerGroup.js";
import User from "../models/User.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";

/** Admin customer segments ("customer groups"). */

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  return !["false", "0", "no", "off", ""].includes(String(value).trim().toLowerCase());
}

function readCustomers(value: unknown): mongoose.Types.ObjectId[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new ValidationError({ customers: ["customers must be an array of user ids"] });
  }
  const ids = new Set<string>();
  for (const entry of value) {
    const id = String(entry ?? "").trim();
    if (!id) continue;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new ValidationError({ customers: ["One or more customer ids are invalid"] });
    }
    ids.add(id);
  }
  return [...ids].map((id) => new mongoose.Types.ObjectId(id));
}

async function assertCustomersExist(ids: mongoose.Types.ObjectId[]): Promise<void> {
  if (ids.length === 0) return;
  const found = await User.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) {
    throw new ValidationError({
      customers: ["One or more selected customers no longer exist"],
    });
  }
}

function serializeGroup(group: any): Record<string, unknown> {
  const customers = Array.isArray(group?.customers) ? group.customers : [];
  return {
    _id: String(group._id),
    name: String(group.name ?? ""),
    description: group.description ?? null,
    customers: customers
      .map((customer: any) => {
        if (!customer || typeof customer !== "object" || !customer._id) return null;
        return {
          _id: String(customer._id),
          name: customer.name ?? null,
          email: customer.email ?? null,
        };
      })
      .filter(Boolean),
    isActive: group.isActive !== false,
    createdAt: group.createdAt ? new Date(group.createdAt) : null,
    updatedAt: group.updatedAt ? new Date(group.updatedAt) : null,
  };
}

async function loadGroup(id: string): Promise<any> {
  const group = await CustomerGroup.findById(id)
    .populate("customers", "name email")
    .lean();
  if (!group) throw new AppError("Customer group not found", 404);
  return group;
}

/* --------------------------------- list --------------------------------- */

export async function listCustomerGroups(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const skip = (page - 1) * limit;
  const search = String(req.query.search ?? "").trim();

  const query: Record<string, any> = {};
  if (search) {
    const re = new RegExp(escapeRegex(search), "i");
    query.$or = [{ name: re }, { description: re }];
  }

  const [groups, total] = await Promise.all([
    CustomerGroup.find(query)
      .populate("customers", "name email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    CustomerGroup.countDocuments(query),
  ]);

  res.json({
    data: {
      groups: groups.map(serializeGroup),
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
    },
  });
}

/* -------------------------------- create -------------------------------- */

export async function createCustomerGroup(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();

  const body = req.body ?? {};
  const name = String(body.name ?? "").trim();
  if (!name) {
    throw new ValidationError({ name: ["Name is required"] });
  }
  if (name.length > 120) {
    throw new ValidationError({ name: ["Name must be 120 characters or fewer"] });
  }

  const description =
    body.description === undefined || body.description === null
      ? null
      : String(body.description).trim().slice(0, 1000) || null;
  const customers = readCustomers(body.customers) ?? [];
  const isActive = readBoolean(body.isActive, true);

  if (await CustomerGroup.exists({ name })) {
    throw new AppError("A customer group with this name already exists.", 409);
  }
  await assertCustomersExist(customers);

  const created = await CustomerGroup.create({
    name,
    description,
    customers,
    isActive,
  }).catch((error: any) => {
    if (error?.code === 11000) {
      throw new AppError("A customer group with this name already exists.", 409);
    }
    throw error;
  });

  res.status(201).json({
    success: true,
    data: serializeGroup(await loadGroup(String(created._id))),
  });
}

/* -------------------------------- update -------------------------------- */

export async function updateCustomerGroup(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid customer group id"] });
  }
  await connection();

  const existing = await CustomerGroup.findById(id).select("_id").lean();
  if (!existing) throw new AppError("Customer group not found", 404);

  const body = req.body ?? {};
  const updates: Record<string, any> = {};

  if (body.name !== undefined) {
    const name = String(body.name ?? "").trim();
    if (!name) throw new ValidationError({ name: ["Name is required"] });
    if (name.length > 120) {
      throw new ValidationError({ name: ["Name must be 120 characters or fewer"] });
    }
    if (await CustomerGroup.exists({ name, _id: { $ne: existing._id } })) {
      throw new AppError("A customer group with this name already exists.", 409);
    }
    updates.name = name;
  }

  if (body.description !== undefined) {
    updates.description =
      body.description === null
        ? null
        : String(body.description).trim().slice(0, 1000) || null;
  }

  if (body.customers !== undefined) {
    const customers = readCustomers(body.customers) ?? [];
    await assertCustomersExist(customers);
    updates.customers = customers;
  }

  if (body.isActive !== undefined) {
    updates.isActive = readBoolean(body.isActive, true);
  }

  if (Object.keys(updates).length > 0) {
    await CustomerGroup.updateOne(
      { _id: existing._id },
      { $set: updates },
    ).catch((error: any) => {
      if (error?.code === 11000) {
        throw new AppError("A customer group with this name already exists.", 409);
      }
      throw error;
    });
  }

  res.json({
    success: true,
    data: serializeGroup(await loadGroup(id)),
  });
}

/* -------------------------------- delete -------------------------------- */

export async function deleteCustomerGroup(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid customer group id"] });
  }
  await connection();

  const deleted = await CustomerGroup.findByIdAndDelete(id);
  if (!deleted) throw new AppError("Customer group not found", 404);
  res.json({ success: true });
}
