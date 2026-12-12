import slugify from "slugify";

/**
 * Canonical storefront content links.
 *
 * The web storefront, the customer app and every merchandising surface share
 * one link contract:
 *
 *   /products/<slug>/<id>        Product
 *   /category/<slug>/<id>        Category
 *   /collections/<slug>/<id>     Collection
 *   /brands/<slug>/<id>          Brand
 *   /promotions/<id>             Promotion
 *   /pages/<slug>                Page (CMS)
 *   /stores/<slug>               Store profile
 *
 * Older one-segment links (`/collections/<id>`, `/brands/<id>`, …) and the
 * legacy `/brandStore?brandId=<id>` route are accepted as well.
 */

export type ContentLinkType =
  | "Product"
  | "Category"
  | "Collection"
  | "Brand"
  | "Promotion"
  | "Page"
  | "Store";

export interface ParsedContentLink {
  contentType: ContentLinkType;
  /** ObjectId when the link carries one, otherwise a slug. */
  identifier: string;
  /** Slug carried by the link (null when only an id is present). */
  slug: string | null;
  /** Canonical same-site path for the parsed content. */
  path: string;
}

const OBJECT_ID = /^[a-f0-9]{24}$/i;

export function isObjectId(value: string): boolean {
  return OBJECT_ID.test(value);
}

/** Slug used for name-based links (collections and promotions have no slug). */
export function slugifyContentName(value: string): string {
  return slugify(String(value ?? ""), {
    lower: true,
    strict: true,
    trim: true,
  });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function reencode(segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

export function parseContentLink(raw: string): ParsedContentLink | null {
  const text = String(raw ?? "").trim();
  if (!text || text.startsWith("#")) return null;

  let url: URL;
  try {
    // A base only matters for relative links; absolute links keep their host.
    url = new URL(text, "https://novaorizon.invalid");
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const segments = url.pathname
    .split("/")
    .map(safeDecode)
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  const head = segments[0].toLowerCase();

  // Legacy brand store route: /brandStore?brandId=<id>
  if (head === "brandstore") {
    const brandId =
      url.searchParams.get("brandId") ?? url.searchParams.get("brand");
    if (!brandId) return null;
    return {
      contentType: "Brand",
      identifier: brandId,
      slug: null,
      path: `/brands/${brandId}`,
    };
  }

  const tail = segments[segments.length - 1];
  const middle = segments.length >= 3 ? segments[1] : null;
  const tailIsId = isObjectId(tail);

  switch (head) {
    case "products":
    case "category":
    case "collections":
    case "brands": {
      const contentType: ContentLinkType =
        head === "products"
          ? "Product"
          : head === "category"
            ? "Category"
            : head === "collections"
              ? "Collection"
              : "Brand";
      return {
        contentType,
        identifier: tail,
        slug: tailIsId ? middle : tail,
        path: `/${head}/${reencode(segments.slice(1))}`,
      };
    }
    case "promotions": {
      const idOrSlug = tail;
      return {
        contentType: "Promotion",
        identifier: idOrSlug,
        slug: tailIsId ? middle : idOrSlug,
        path: `/promotions/${reencode(segments.slice(1))}`,
      };
    }
    case "pages": {
      const slug = segments[1] ?? "";
      if (!slug) return null;
      return {
        contentType: "Page",
        identifier: slug,
        slug,
        path: `/pages/${encodeURIComponent(slug)}`,
      };
    }
    case "stores": {
      const slug = segments[1] ?? "";
      if (!slug) return null;
      return {
        contentType: "Store",
        identifier: slug,
        slug,
        path: `/stores/${encodeURIComponent(slug)}`,
      };
    }
    default:
      return null;
  }
}
