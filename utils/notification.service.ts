import { connection } from "../config/db.js";
import Notification from "../models/Notification.js";
import User from "../models/User.js";
import { getPusher } from "./pusher.js";

export type NotificationKind =
  | "order"
  | "payment"
  | "promotion"
  | "product"
  | "system";

const RECIPIENT_ROLES = ["admin"] as const;

/**
 * Send the same message to every active admin.
 * Creates one Notification doc per admin and broadcasts a single Pusher
 * event on the `admin-notifications` channel.
 *
 * Returns `{ success: true, count }` when at least one admin was reached.
 */
export async function notifyAdmins(
  kind: NotificationKind,
  message: string,
): Promise<{ success: boolean; count?: number; error?: string }> {
  try {
    await connection();

    const admins = await User.find({
      role: { $in: RECIPIENT_ROLES },
      status: "active",
      deletedAt: null,
    })
      .select("_id")
      .lean();

    if (admins.length === 0) {
      console.warn(`[notify:${kind}] No active admins found — skipping.`);
      return { success: false, error: "No admins found" };
    }

    const now = new Date();
    const docs = admins.map((a: any) => ({
      userId: a._id,
      message,
      type: kind,
      isRead: false,
      timestamp: now,
    }));

    const inserted = await Notification.insertMany(docs);

    const pusher = getPusher();
    if (pusher) {
      await pusher.trigger("admin-notifications", "new-notification", {
        id: String(inserted[0]._id),
        message,
        type: kind,
        timestamp: now.toISOString(),
      });
    }

    return { success: true, count: admins.length };
  } catch (error: any) {
    console.error(`[notify:${kind}] Failed:`, error);
    return { success: false, error: error?.message ?? "Unknown error" };
  }
}

/* ------------------------- convenience wrappers ------------------------- */

export interface NewOrderParams {
  orderNumber: string;
  customerName?: string;
  total?: number;
  currency?: string;
}

export async function notifyAdminsAboutNewOrder(params: NewOrderParams) {
  const { orderNumber, customerName, total, currency = "CFA" } = params;
  const pieces = [`New order #${orderNumber}`];
  if (customerName) pieces.push(`from ${customerName}`);
  if (typeof total === "number")
    pieces.push(`— ${currency} ${total.toFixed(2)}`);
  return notifyAdmins("order", pieces.join(" "));
}

export interface PaymentSuccessParams {
  orderNumber: string;
  customerName?: string;
  total?: number;
  currency?: string;
  transactionId?: string;
}

export async function notifyAdminsAboutPaymentSuccess(
  params: PaymentSuccessParams,
) {
  const {
    orderNumber,
    customerName,
    total,
    currency = "CFA",
    transactionId,
  } = params;
  const pieces = [`Payment received for order #${orderNumber}`];
  if (typeof total === "number")
    pieces.push(`— ${currency} ${total.toFixed(2)}`);
  if (customerName) pieces.push(`from ${customerName}`);
  if (transactionId) pieces.push(`(txn ${transactionId})`);
  return notifyAdmins("payment", pieces.join(" "));
}

export interface CustomerOrderNotificationParams {
  userId?: unknown;
  orderNumber: string;
  title: string;
  message: string;
  type: "order" | "payment";
  data?: Record<string, unknown>;
}

/** Persist an order update for the customer and publish it to their private app channel. */
export async function notifyCustomerAboutOrderUpdate(
  params: CustomerOrderNotificationParams,
): Promise<void> {
  if (!params.userId) return;
  await connection();

  const userId = String(params.userId);
  const user: any = await User.findById(userId)
    .select("status deletedAt preferences.notifications.push")
    .lean();
  if (!user || user.status !== "active" || user.deletedAt) return;

  const timestamp = new Date();
  const data = { orderNumber: params.orderNumber, ...(params.data ?? {}) };
  const notification = await Notification.create({
    userId,
    title: params.title,
    message: params.message,
    type: params.type,
    orderNumber: params.orderNumber,
    data,
    isRead: false,
    timestamp,
  });

  if (user.preferences?.notifications?.push === false) return;
  const pusher = getPusher();
  if (!pusher) return;

  await pusher.trigger(`private-user-${userId}-notifications`, "new-notification", {
    _id: String(notification._id),
    title: params.title,
    message: params.message,
    type: params.type,
    orderNumber: params.orderNumber,
    data,
    isRead: false,
    timestamp: timestamp.toISOString(),
  });
}
