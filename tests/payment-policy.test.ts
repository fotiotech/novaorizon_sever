import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECKOUT_PAYMENT_METHODS,
  isSupportedCheckoutPaymentMethod,
  normalizePaymentSettingsDefaultMethod,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/payment-policy.ts";

test("payment policy: mobile money is the only new-order method", () => {
  assert.deepEqual([...CHECKOUT_PAYMENT_METHODS], ["MobileMoney"]);
  assert.equal(isSupportedCheckoutPaymentMethod("MobileMoney"), true);
});

test("payment policy: cash on delivery and legacy stubs are rejected", () => {
  for (const method of ["CashOnDelivery", "cash_on_delivery", "COD", "PayPal", "CreditCard", "", null, undefined]) {
    assert.equal(isSupportedCheckoutPaymentMethod(method), false, String(method));
  }
});

test("payment settings: legacy COD default normalizes to mobile money", () => {
  assert.equal(normalizePaymentSettingsDefaultMethod("cash_on_delivery"), "mobile_money");
  assert.equal(normalizePaymentSettingsDefaultMethod("mobile_money"), "mobile_money");
  assert.equal(normalizePaymentSettingsDefaultMethod("card"), "card");
  assert.equal(normalizePaymentSettingsDefaultMethod("bank_transfer"), "bank_transfer");
  assert.equal(normalizePaymentSettingsDefaultMethod("nonsense"), "mobile_money");
});
