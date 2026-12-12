import test from "node:test";
import assert from "node:assert/strict";
import {
  isObjectId,
  parseContentLink,
  slugifyContentName,
  // @ts-ignore Node's type-stripping runner needs the .ts specifier.
} from "../utils/content-links.ts";

const PRODUCT_ID = "6abbbc2ae940ee1b3868833c";
const COLLECTION_ID = "6aec267cff10d5d5bc52539d";
const BRAND_ID = "672cc208561c413c01282a46";
const CATEGORY_ID = "6a8c74ec9b8e1a645b2da7a3";
const PROMOTION_ID = "6a8726261903230ce66dbc1d";

test("links: canonical product link", () => {
  const parsed = parseContentLink(
    `/products/casque-sans-fil-oraimo/${PRODUCT_ID}?utm=1`,
  );
  assert.equal(parsed?.contentType, "Product");
  assert.equal(parsed?.identifier, PRODUCT_ID);
  assert.equal(parsed?.slug, "casque-sans-fil-oraimo");
  assert.equal(parsed?.path, `/products/casque-sans-fil-oraimo/${PRODUCT_ID}`);
});

test("links: single-segment product id", () => {
  const parsed = parseContentLink(`/products/${PRODUCT_ID}`);
  assert.equal(parsed?.identifier, PRODUCT_ID);
  assert.equal(parsed?.slug, null);
});

test("links: slug-only product link", () => {
  const parsed = parseContentLink("/products/boompop-air");
  assert.equal(parsed?.contentType, "Product");
  assert.equal(parsed?.identifier, "boompop-air");
  assert.equal(parsed?.slug, "boompop-air");
});

test("links: category slug with encoded breadcrumb", () => {
  const parsed = parseContentLink(
    `/category/all-category%3Eelectronics>audio/${CATEGORY_ID}`,
  );
  assert.equal(parsed?.contentType, "Category");
  assert.equal(parsed?.identifier, CATEGORY_ID);
  assert.equal(parsed?.slug, "all-category>electronics>audio");
});

test("links: collection link carries slug and id", () => {
  const parsed = parseContentLink(`/collections/best-deals/${COLLECTION_ID}`);
  assert.equal(parsed?.contentType, "Collection");
  assert.equal(parsed?.identifier, COLLECTION_ID);
  assert.equal(parsed?.slug, "best-deals");
});

test("links: legacy collection id-only link", () => {
  const parsed = parseContentLink(`/collections/${COLLECTION_ID}`);
  assert.equal(parsed?.contentType, "Collection");
  assert.equal(parsed?.identifier, COLLECTION_ID);
  assert.equal(parsed?.slug, null);
});

test("links: brand link", () => {
  const parsed = parseContentLink(`/brands/oraimo/${BRAND_ID}`);
  assert.equal(parsed?.contentType, "Brand");
  assert.equal(parsed?.identifier, BRAND_ID);
  assert.equal(parsed?.slug, "oraimo");
});

test("links: legacy brand store route", () => {
  const parsed = parseContentLink(`/brandStore?brandId=${BRAND_ID}`);
  assert.equal(parsed?.contentType, "Brand");
  assert.equal(parsed?.identifier, BRAND_ID);
});

test("links: promotion id", () => {
  const parsed = parseContentLink(`/promotions/${PROMOTION_ID}`);
  assert.equal(parsed?.contentType, "Promotion");
  assert.equal(parsed?.identifier, PROMOTION_ID);
});

test("links: promotion slug", () => {
  const parsed = parseContentLink("/promotions/spring-sale");
  assert.equal(parsed?.contentType, "Promotion");
  assert.equal(parsed?.identifier, "spring-sale");
  assert.equal(parsed?.slug, "spring-sale");
});

test("links: page uses first segment as slug", () => {
  const parsed = parseContentLink("/pages/privacy-policy");
  assert.equal(parsed?.contentType, "Page");
  assert.equal(parsed?.identifier, "privacy-policy");
  assert.equal(parsed?.path, "/pages/privacy-policy");
});

test("links: legacy page link with trailing id ignores the id", () => {
  const parsed = parseContentLink(
    "/pages/privacy-policy/6b1578e0013037209b07b26b",
  );
  assert.equal(parsed?.identifier, "privacy-policy");
  assert.equal(parsed?.path, "/pages/privacy-policy");
});

test("links: store profile", () => {
  const parsed = parseContentLink("/stores/novaorizon-5c1d9d");
  assert.equal(parsed?.contentType, "Store");
  assert.equal(parsed?.identifier, "novaorizon-5c1d9d");
});

test("links: absolute same-site URL", () => {
  const parsed = parseContentLink(
    `https://novaorizon.com/collections/best-deals/${COLLECTION_ID}`,
  );
  assert.equal(parsed?.identifier, COLLECTION_ID);
});

test("links: unsupported routes return null", () => {
  assert.equal(parseContentLink("/cart"), null);
  assert.equal(parseContentLink("/checkout/payment"), null);
  assert.equal(parseContentLink(""), null);
  assert.equal(parseContentLink("#fragment"), null);
});

test("links: object id detection", () => {
  assert.equal(isObjectId(PRODUCT_ID), true);
  assert.equal(isObjectId("best-deals"), false);
});

test("links: name slugify matches storefront slugs", () => {
  assert.equal(slugifyContentName("Best deals"), "best-deals");
  assert.equal(slugifyContentName("You rescently viewed"), "you-rescently-viewed");
});
