import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  normalizeRelatedProducts,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/related-products.ts";

const ID_A = "6abbbc2ae940ee1b3868833c";
const ID_B = "6aec267cff10d5d5bc52539d";
const ID_C = "6a8c74ec9b8e1a645b2da7a3";
const ID_D = "672cc208561c413c01282a46";
const ID_E = "6a8726261903230ce66dbc1d";
const ID_F = "64f1a2b3c4d5e6f7a8b9c0d1";

test("related products: accepts web and mobile picker shapes", () => {
  const rows = normalizeRelatedProducts([
    { id: ID_A, relationshipType: "Accessory" },
    { id: ID_B, name: "Mobile picked product", relationshipType: "Similar" },
  ]);

  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => row.product.toString()),
    [ID_A, ID_B],
  );
  assert.deepEqual(
    rows.map((row) => row.relationshipType),
    ["Accessory", "Similar"],
  );
  assert.ok(rows[0].product instanceof mongoose.Types.ObjectId);
  assert.deepEqual(Object.keys(rows[0]), ["product", "relationshipType"]);
});

test("related products: accepts nested, product-id and plain-id shapes", () => {
  const rows = normalizeRelatedProducts([
    { product: { _id: ID_A, name: "Nested product" }, relationshipType: "Bundle" },
    { product: { id: ID_B }, relationshipType: "Replacement" },
    { product: ID_C, relationshipType: "Cross-sell" },
    { product: new mongoose.Types.ObjectId(ID_D), relationshipType: "Upsell" },
    { productId: ID_E, relationshipType: "Accessory" },
    ID_F,
  ]);

  assert.deepEqual(
    rows.map((row) => row.product.toString()),
    [ID_A, ID_B, ID_C, ID_D, ID_E, ID_F],
  );
  assert.deepEqual(
    rows.map((row) => row.relationshipType),
    ["Bundle", "Replacement", "Cross-sell", "Upsell", "Accessory", ""],
  );
});

test("related products: dedupes ids and keeps the first occurrence", () => {
  const rows = normalizeRelatedProducts([
    { id: ID_A, relationshipType: "  Accessory  " },
    { product: { _id: ID_A }, relationshipType: "Duplicate" },
    { id: ID_A.toUpperCase(), relationshipType: "Duplicate uppercase" },
    { id: ID_B, name: "Second", relationshipType: "   " },
  ]);

  assert.deepEqual(
    rows.map((row) => row.product.toString()),
    [ID_A, ID_B],
  );
  assert.deepEqual(
    rows.map((row) => row.relationshipType),
    ["Accessory", ""],
  );
});

test("related products: drops invalid ids and excluded products", () => {
  const rows = normalizeRelatedProducts(
    [
      ID_A,
      "",
      null,
      undefined,
      {},
      { name: "Missing id" },
      { id: "not-an-object-id", relationshipType: "Invalid" },
      // 12 characters: ObjectId.isValid would accept this legacy quirk.
      "abcdefghijkl",
      { product: { _id: "bad-id" }, relationshipType: "Invalid nested" },
      { id: ID_D, relationshipType: "Excluded" },
      { _id: ID_B, relationshipType: "  Nested id  " },
      { id: ID_C, relationshipType: "Kept" },
    ],
    { excludeId: ID_D },
  );

  assert.deepEqual(
    rows.map((row) => row.product.toString()),
    [ID_A, ID_B, ID_C],
  );
  assert.deepEqual(
    rows.map((row) => row.relationshipType),
    ["", "Nested id", "Kept"],
  );
});

test("related products: excludeId accepts an ObjectId and non-arrays yield []", () => {
  const rows = normalizeRelatedProducts(
    [{ id: ID_A, relationshipType: "Excluded" }, { id: ID_B }],
    { excludeId: new mongoose.Types.ObjectId(ID_A) },
  );
  assert.deepEqual(
    rows.map((row) => row.product.toString()),
    [ID_B],
  );
  assert.deepEqual(normalizeRelatedProducts(null), []);
  assert.deepEqual(normalizeRelatedProducts("not-an-array"), []);
  assert.deepEqual(normalizeRelatedProducts(undefined), []);
});
