import axios from "axios";
import { env } from "../config/env.js";
import { AppError } from "../middleware/error.middleware.js";

/** Operators supported by the Monetbil cash-in widget for Cameroon. */
export const MONETBIL_OPERATORS = [
  "CM_ORANGEMONEY",
  "CM_MTNMOBILEMONEY",
  "CM_EUMM",
] as const;

/** True when mobile-money collection is enabled and the widget key is present. */
export function isMonetbilPaymentConfigured(): boolean {
  return Boolean(env.monetbilEnabled && env.monetbilServiceKey);
}

/** True when the opt-in marketplace payout credentials are configured. */
export function isMonetbilPayoutConfigured(): boolean {
  return Boolean(
    env.monetbilDisbursementsEnabled &&
      env.monetbilPayoutServiceKey &&
      env.monetbilPayoutServiceSecret,
  );
}

/**
 * Creates a Monetbil mobile-money payment link for an order.
 * Ported from the storefront's former `lib/monetbil.ts`.
 */
export async function createMonetbilLink(input: {
  amount: number;
  orderNumber: string;
  operator: string;
  phone?: string;
  firstName: string;
  lastName: string;
  email: string;
}): Promise<string> {
  if (!env.monetbilEnabled) {
    throw new AppError("Mobile money payments are currently disabled.", 503);
  }
  const key = env.monetbilServiceKey;
  if (!key) throw new AppError("Mobile money is not configured.", 503);

  const appUrl = env.frontendUrl.replace(/\/$/, "");
  let notifyUrl = env.monetbilNotifyUrl || `${appUrl}/api/payments/monetbil`;
  if (env.monetbilNotifyToken) {
    const target = new URL(notifyUrl);
    target.searchParams.set("token", env.monetbilNotifyToken);
    notifyUrl = target.toString();
  }

  const response = await axios.post(
    `https://api.monetbil.com/widget/v2.1/${encodeURIComponent(key)}`,
    {
      amount: Math.round(input.amount),
      phone: input.phone || undefined,
      locale: "en",
      operator: input.operator,
      country: "CM",
      currency: "XAF",
      item_ref: input.orderNumber,
      payment_ref: input.orderNumber,
      user: `${input.firstName} ${input.lastName}`.trim(),
      first_name: input.firstName,
      last_name: input.lastName,
      email: input.email,
      return_url: `${appUrl}/checkout/payment/success?payment_ref=${encodeURIComponent(input.orderNumber)}`,
      notify_url: notifyUrl,
    },
    { timeout: 15_000 },
  );

  if (!response.data?.success || !response.data?.payment_url) {
    console.error("[monetbil] link generation failed:", response.data);
    throw new AppError("Monetbil rejected the payment request", 502);
  }

  return String(response.data.payment_url);
}

export interface MonetbilDisbursementResult {
  status: "processing" | "paid" | "failed";
  transactionId: string | null;
  operatorTransactionId: string | null;
  processingNumber: string;
  message: string;
}

export function isMonetbilDisbursementConfigured(): boolean {
  return Boolean(
    env.monetbilDisbursementsEnabled &&
      env.monetbilPayoutServiceKey &&
      env.monetbilPayoutServiceSecret,
  );
}

/**
 * Sends one store's already-collected online order allocation to its saved
 * mobile-money destination. The caller records the payout attempt first and
 * must treat network timeouts as unknown, never as a safe automatic retry.
 */
export async function requestMonetbilDisbursement(input: {
  processingNumber: string;
  phone: string;
  operator: string;
  amount: number;
}): Promise<MonetbilDisbursementResult> {
  if (!isMonetbilDisbursementConfigured()) {
    throw new AppError("Monetbil store payouts are not enabled or configured.", 503);
  }

  const body: Record<string, unknown> = {
    service_key: env.monetbilPayoutServiceKey,
    service_secret: env.monetbilPayoutServiceSecret,
    processing_number: input.processingNumber,
    phonenumber: input.phone,
    amount: Math.round(input.amount),
    operator: input.operator,
  };
  if (env.monetbilPayoutNotificationUrl && env.monetbilPayoutNotifyToken) {
    const callback = new URL(env.monetbilPayoutNotificationUrl);
    if (callback.protocol !== "https:") {
      throw new AppError("Monetbil payout notification URL must use HTTPS.", 500);
    }
    callback.searchParams.set("token", env.monetbilPayoutNotifyToken);
    body.payout_notification_url = callback.toString();
  }

  const response = await axios.post(
    "https://api.monetbil.com/payment/v1/payouts/withdrawal",
    body,
    { timeout: 30_000 },
  );
  const result = response.data ?? {};
  const message = String(result.message ?? "Monetbil returned no payout message.").slice(0, 500);
  const success = result.success === true || result.success === 1 || result.success === "true";
  const queued = /queued|notification/i.test(message);

  return {
    status: !success ? "failed" : queued ? "processing" : "paid",
    transactionId: result.transaction == null ? null : String(result.transaction),
    operatorTransactionId:
      result.operator_transaction_id == null
        ? null
        : String(result.operator_transaction_id),
    processingNumber: String(result.processing_number ?? input.processingNumber),
    message,
  };
}

export function normalizeMonetbilPayoutCallback(input: Record<string, unknown>): {
  processingNumber: string;
  status: "processing" | "paid" | "failed" | null;
  transactionId: string | null;
  operatorTransactionId: string | null;
  message: string;
} | null {
  const processingNumber = String(input.processing_number ?? input.processingNumber ?? "").trim();
  if (!processingNumber) return null;
  const message = String(input.message ?? "").slice(0, 500);
  const success = input.success === true || input.success === 1 || input.success === "true";
  const explicitStatus = String(input.status ?? "").toLowerCase();
  const queued = /queued|processing|pending/i.test(`${explicitStatus} ${message}`);
  const failed = input.success === false || input.success === 0 || input.success === "false" ||
    /failed|error|rejected/i.test(`${explicitStatus} ${message}`);
  const explicitSuccess = ["1", "success", "completed", "complete", "paid"].includes(explicitStatus);
  const status = queued ? "processing" : failed ? "failed" : success || explicitSuccess ? "paid" : null;
  if (!status) return null;
  return {
    processingNumber,
    status,
    transactionId:
      input.transaction == null && input.transaction_id == null
        ? null
        : String(input.transaction ?? input.transaction_id),
    operatorTransactionId:
      input.operator_transaction_id == null
        ? null
        : String(input.operator_transaction_id),
    message,
  };
}
export interface MonetbilTransaction {
  status: number;
  amount?: number;
  currency?: string;
  payment_ref?: string;
  transaction_UUID?: string;
}

/**
 * Server-to-server verification. The callback body is never trusted on its
 * own; the gateway is asked for the transaction status before an order is
 * marked paid.
 */
export async function checkMonetbilPayment(
  paymentId: string,
): Promise<MonetbilTransaction | null> {
  try {
    const response = await axios.post(
      "https://api.monetbil.com/payment/v1/checkPayment",
      { paymentId },
      { timeout: 15_000 },
    );

    const transaction = response.data?.transaction;
    if (!transaction) return null;

    return {
      status: Number(transaction.status),
      amount: Number(transaction.amount),
      currency: transaction.currency,
      payment_ref: transaction.payment_ref,
      transaction_UUID: transaction.transaction_UUID,
    };
  } catch (error) {
    console.error("[monetbil] checkPayment failed:", error);
    return null;
  }
}
