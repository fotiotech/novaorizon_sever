import test from "node:test";
import assert from "node:assert/strict";
import {
  SellerSignupSchema,
  SignupSchema,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../schemas/auth.schema.ts";

const baseSeller = {
  name: "Awa Seller",
  email: "seller@example.com",
  password: "Passw0rd!strong",
  businessName: "Awa Store",
};

test("seller signup accepts an account phone object", () => {
  const parsed = SellerSignupSchema.safeParse({
    ...baseSeller,
    phone: { countryCode: "+237", number: " 6 90 00 00 00 " },
  });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.deepEqual(parsed.data.phone, {
      countryCode: "+237",
      number: "6 90 00 00 00",
    });
  }
});

test("seller signup accepts a phone string (mobile signup)", () => {
  const parsed = SellerSignupSchema.safeParse({
    ...baseSeller,
    phone: "+237 690000000",
  });
  assert.equal(parsed.success, true);
});

test("seller signup rejects a too-short phone when one is provided", () => {
  const parsed = SellerSignupSchema.safeParse({
    ...baseSeller,
    phone: { countryCode: "+237", number: "123" },
  });
  assert.equal(parsed.success, false);
});

test("seller signup still allows a missing phone for legacy clients", () => {
  const parsed = SellerSignupSchema.safeParse(baseSeller);
  assert.equal(parsed.success, true);
});

test("storefront customer signup does not require or expose seller phone", () => {
  const parsed = SignupSchema.safeParse({
    name: "Customer Name",
    email: "customer@example.com",
    password: "Passw0rd!strong",
    phone: "+237 690000000",
  });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal("phone" in parsed.data, false);
  }
});
