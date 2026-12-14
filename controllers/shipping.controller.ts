import type { Request, Response } from "express";
import mongoose from "mongoose";
import Shipping from "../models/Shipping.js";
import Order from "../models/Order.js";
import "../models/User.js";
import { connection } from "../config/db.js";
import { AppError, ValidationError } from "../middleware/error.middleware.js";
import { notifyCustomerAboutOrderUpdate } from "../utils/notification.service.js";

function param(req: Request, key: string): string {
  const raw = req.params[key];
  return Array.isArray(raw) ? raw[0] : raw;
}

const statusTransitions: Record<string, string[]> = {
  // New shipments are created with the schema default "processing".
  processing: ["assigned", "in_transit", "cancelled", "returned"],
  pending: ["assigned", "in_transit", "cancelled"],
  assigned: ["in_transit", "cancelled"],
  in_transit: ["delivered", "returned"],
  delivered: ["completed", "returned"],
  returned: [],
  completed: [],
  cancelled: [],
};

export async function createShipping(
  req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const shipping = await Shipping.create(req.body ?? {});
  res.status(201).json({ success: true, data: shipping.toObject() });
}

export async function getShippingById(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid shipping ID"] });
  }
  await connection();
  const shipping = await Shipping.findById(id).lean();
  if (!shipping) throw new AppError("Shipping entry not found", 404);
  res.json({ data: shipping });
}

export async function getAllShippings(
  _req: Request,
  res: Response,
): Promise<void> {
  await connection();
  const shippings = await Shipping.find({})
    .populate("orderId", "orderNumber total orderStatus userId")
    .populate("userId", "name email")
    .sort({ createdAt: -1 })
    .lean();
  res.json({
    data: shippings.map((shipment: any) => {
      const order = shipment.orderId ?? {};
      const customer = shipment.userId ?? {};
      return {
        ...shipment,
        orderId: order._id ?? shipment.orderId,
        userId: customer._id ?? shipment.userId,
        // Additive display fields so admin clients do not need extra joins.
        orderNumber: order.orderNumber ?? null,
        orderTotal: order.total ?? null,
        orderStatus: order.orderStatus ?? null,
        customerName: customer.name ?? null,
        customerEmail: customer.email ?? null,
      };
    }),
  });
}

export async function updateShipping(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid shipping ID"] });
  }
  await connection();

  const data = req.body ?? {};
  const shipping = await Shipping.findById(id);
  if (!shipping) throw new AppError(`Shipping entry ${id} not found`, 404);

  if (data.status && data.status !== shipping.status) {
    if (!statusTransitions[shipping.status]?.includes(data.status)) {
      throw new AppError(
        `Invalid status transition from ${shipping.status} to ${data.status}`,
        400,
      );
    }
  }

  const updateData: Record<string, any> = { ...data };
  // Stamp the shipment timestamps that the order sync mirrors.
  if (data.status === "in_transit" && !shipping.shippedAt) {
    updateData.shippedAt = new Date();
  }
  if (data.status === "delivered" && !shipping.deliveredAt) {
    updateData.deliveredAt = new Date();
  }
  if (data.status === "returned") {
    updateData.returnReason = data.returnReason;
  } else if (shipping.status !== "returned" && data.status !== "returned") {
    // NOTE: preserved from original — mongoose ignores `undefined` in $set,
    // so this never actually clears returnReason. If you want it cleared,
    // use `$unset: { returnReason: "" }` in a separate update block.
    updateData.returnReason = undefined;
  }

  const updated = await Shipping.findByIdAndUpdate(id, updateData, {
    new: true,
    runValidators: true,
  });

  if (data.status && data.status !== shipping.status) {
    // Shipping has its own vocabulary; map it onto the order lifecycle.
    const shippingStatusMap: Record<string, "pending" | "shipped" | "delivered"> = {
      processing: "pending",
      pending: "pending",
      assigned: "pending",
      in_transit: "shipped",
      delivered: "delivered",
      completed: "delivered",
      returned: "delivered",
    };

    const now = new Date();
    const patch: Record<string, any> = {};
    const mapped = shippingStatusMap[data.status];
    if (mapped) patch.shippingStatus = mapped;

    const orderPatch: Record<string, any> = {};
    if (data.status === "in_transit") {
      Object.assign(orderPatch, {
        orderStatus: "shipped",
        shippedAt: now,
        shippingDate: now,
      });
    } else if (data.status === "delivered" || data.status === "completed") {
      Object.assign(orderPatch, {
        orderStatus: "delivered",
        deliveredAt: now,
        deliveryDate: now,
      });
    }

    const previousOrder = Object.keys(orderPatch).length
      ? await Order.findById(shipping.orderId).select("orderStatus").lean()
      : null;
    const linkedOrder = await Order.findByIdAndUpdate(
      shipping.orderId,
      {
        ...(Object.keys(patch).length ? { $set: patch } : {}),
        ...(Object.keys(orderPatch).length
          ? {
              $set: { ...(patch ?? {}), ...orderPatch },
              $push: {
                statusHistory: {
                  status:
                    data.status === "in_transit" ? "shipped" : "delivered",
                  at: now,
                  note: "Updated from shipping",
                },
              },
            }
          : {}),
      },
      { new: true, runValidators: false },
    ).select("userId orderNumber");

    if (
      linkedOrder &&
      previousOrder?.orderStatus !== orderPatch.orderStatus &&
      (orderPatch.orderStatus === "shipped" ||
        orderPatch.orderStatus === "delivered")
    ) {
      const shipped = orderPatch.orderStatus === "shipped";
      void notifyCustomerAboutOrderUpdate({
        userId: linkedOrder.userId,
        orderNumber: linkedOrder.orderNumber,
        title: shipped ? "Order shipped" : "Order delivered",
        message: shipped
          ? `Order #${linkedOrder.orderNumber} has shipped.`
          : `Order #${linkedOrder.orderNumber} was delivered.`,
        type: "order",
        data: { orderStatus: orderPatch.orderStatus },
      }).catch((err) => {
        console.error("[updateShipping] customer order notification failed:", err);
      });
    }
  }

  res.json({ success: true, data: updated?.toObject() });
}

export async function deleteShipping(
  req: Request,
  res: Response,
): Promise<void> {
  const id = param(req, "id");
  if (!mongoose.Types.ObjectId.isValid(id)) {
    throw new ValidationError({ id: ["Invalid shipping ID"] });
  }
  await connection();

  const deleted = await Shipping.findByIdAndDelete(id);
  if (!deleted) throw new AppError("Shipping entry not found", 404);
  res.json({ success: true });
}
