import type { Request } from "express";

export const PRODUCT_LOCALES = ["fr"] as const;
export type ProductLocale = (typeof PRODUCT_LOCALES)[number];

export interface ProductTranslation {
  name?: string;
  shortDescription?: string;
  description?: string;
}

/** Locale requested by the public catalog (`?locale=fr`); null when unknown. */
export function productLocale(req: Request): ProductLocale | null {
  const raw = String(req.query.locale ?? "")
    .trim()
    .toLowerCase();
  return (PRODUCT_LOCALES as readonly string[]).includes(raw)
    ? (raw as ProductLocale)
    : null;
}

/**
 * Normalizes the translations payload accepted by the admin product API:
 * only supported locales and only non-empty translated strings.
 */
export function sanitizeProductTranslations(
  raw: any,
): Record<string, ProductTranslation> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, ProductTranslation> = {};
  for (const locale of PRODUCT_LOCALES) {
    const entry = raw[locale];
    if (!entry || typeof entry !== "object") continue;
    const clean: ProductTranslation = {};
    for (const key of ["name", "shortDescription", "description"] as const) {
      const value = entry[key];
      if (typeof value === "string" && value.trim()) {
        clean[key] = value.trim();
      }
    }
    if (Object.keys(clean).length) result[locale] = clean;
  }
  return result;
}

/**
 * Overlays a locale's translated product fields on the canonical (English)
 * document for public reads. Falls back per field when a translation is
 * missing, so partially translated products still render.
 */
export function localizeProduct<T extends Record<string, any>>(
  product: T,
  locale: ProductLocale | null,
): T {
  if (!product || !locale) return product;
  const translated = product.translations?.[locale];
  if (!translated) return product;
  return {
    ...product,
    name: translated.name || product.name,
    shortDescription: translated.shortDescription ?? product.shortDescription,
    description: translated.description ?? product.description,
    contentLocale: locale,
  };
}
