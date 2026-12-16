import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidBarcode,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/barcode.ts";

test("barcode validation handles missing values without throwing", () => {
  assert.equal(isValidBarcode(undefined as any), false);
  assert.equal(isValidBarcode(null as any), false);
  assert.equal(isValidBarcode(""), false);
  assert.equal(isValidBarcode("123"), false);
});

test("barcode validation accepts a valid EAN-13 value", () => {
  // 4006381333931 is a valid EAN-13 barcode.
  assert.equal(isValidBarcode("4006381333931", "EAN-13"), true);
});
