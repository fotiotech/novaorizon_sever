/**
 * Checkout payment policy after the Monetbil migration (2026-12-29).
 *
 * - Mobile money (Monetbil) is the only payment method for NEW orders.
 * - Cash on delivery has been removed from checkout and payment settings.
 * - Legacy COD orders remain readable/operable through the order and seller
 *   fulfillment code paths, but no new COD order can be created.
 */
export const CHECKOUT_PAYMENT_METHODS = ["MobileMoney"] as const;
export type CheckoutPaymentMethod = (typeof CHECKOUT_PAYMENT_METHODS)[number];

export function isSupportedCheckoutPaymentMethod(value: unknown): boolean {
  return (CHECKOUT_PAYMENT_METHODS as readonly string[]).includes(String(value));
}

export const PAYMENT_SETTINGS_DEFAULT_METHODS = [
  "mobile_money",
  "card",
  "bank_transfer",
] as const;
export type PaymentSettingsDefaultMethod =
  (typeof PAYMENT_SETTINGS_DEFAULT_METHODS)[number];

/**
 * Normalizes legacy `cash_on_delivery` to `mobile_money` so existing settings
 * documents and old admin payloads cannot re-introduce COD.
 */
export function normalizePaymentSettingsDefaultMethod(
  value: unknown,
): PaymentSettingsDefaultMethod {
  const method = String(value ?? "").trim();
  if (method === "cash_on_delivery") return "mobile_money";
  return (PAYMENT_SETTINGS_DEFAULT_METHODS as readonly string[]).includes(method)
    ? (method as PaymentSettingsDefaultMethod)
    : "mobile_money";
}
