import mongoose from "mongoose";
import type { TargetType, ValueType } from "../config/collection-types.js";
import { getEntityConfig } from "./entity-registry.js";

export interface Rule {
  attribute: string;
  operator: string;
  value: any;
  position: number;
}

function coerceScalar(value: any, valueType: ValueType | undefined): any {
  if (valueType === "boolean") {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    return value;
  }
  if (valueType === "number") {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (valueType === "date") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d;
  }
  return value;
}

function coerceByType(value: any, valueType: ValueType | undefined) {
  return Array.isArray(value)
    ? value.map((v) => coerceScalar(v, valueType))
    : coerceScalar(value, valueType);
}

export function buildQueryFromRules(
  rules: Rule[] | undefined,
  targetType: TargetType,
): Record<string, any> {
  const cfg = getEntityConfig(targetType);
  if (!cfg || !rules?.length) return {};

  const attrs = new Map(cfg.attributes.map((a) => [a.value, a]));
  const query: Record<string, any> = {};

  for (const rule of rules) {
    if (!rule.attribute || !rule.operator) continue;
    const attrCfg = attrs.get(rule.attribute);
    let value = rule.value;

    if (attrCfg?.ref) {
      if (Array.isArray(value)) {
        value = value
          .map((v) =>
            mongoose.Types.ObjectId.isValid(v)
              ? new mongoose.Types.ObjectId(v)
              : null,
          )
          .filter(Boolean);
      } else if (
        typeof value === "string" &&
        mongoose.Types.ObjectId.isValid(value)
      ) {
        value = new mongoose.Types.ObjectId(value);
      }
    } else {
      value = coerceByType(value, attrCfg?.valueType);
    }

    if (rule.operator === "$in" || rule.operator === "$nin") {
      const arr = Array.isArray(value) ? value : [value];
      query[rule.attribute] = {
        ...(query[rule.attribute] ?? {}),
        [rule.operator]: arr,
      };
    } else {
      query[rule.attribute] = {
        ...(query[rule.attribute] ?? {}),
        [rule.operator]: value,
      };
    }
  }

  return query;
}

export function pickSlug(doc: any): string | null {
  if (!doc) return null;
  const candidate =
    doc.slug ??
    doc.url_slug ??
    doc.urlSlug ??
    (typeof doc.url === "string" && !/^https?:\/\//.test(doc.url)
      ? doc.url
      : null);
  return typeof candidate === "string" && candidate.length > 0
    ? candidate
    : null;
}

export function buildProductQueryFromScope(scope: any): Record<string, any> {
  const query: Record<string, any> = {};
  const appliesTo: string = scope?.appliesTo ?? "all";
  const toIds = (arr: any[] | undefined) =>
    (arr ?? []).map((id) => new mongoose.Types.ObjectId(String(id)));

  const parts: Record<string, any>[] = [];
  if (appliesTo === "products" || appliesTo === "selected") {
    const ids = toIds(scope?.productIds);
    if (ids.length) parts.push({ _id: { $in: ids } });
  }
  if (appliesTo === "categories" || appliesTo === "selected") {
    const ids = toIds(scope?.categoryIds);
    if (ids.length) parts.push({ categoryId: { $in: ids } });
  }
  if (appliesTo === "brands" || appliesTo === "selected") {
    const ids = toIds(scope?.brandIds);
    if (ids.length) parts.push({ brand: { $in: ids } });
  }

  // Rules and collection membership are resolved after loading candidates.
  // Keep a broad candidate set when either inclusion method is present so
  // static targets do not accidentally mask those dynamic matches.
  const hasDynamicInclusion =
    (scope?.rules?.length ?? 0) > 0 || (scope?.collectionIds?.length ?? 0) > 0;
  if (appliesTo === "selected" && !hasDynamicInclusion && parts.length > 0) {
    query.$or = parts;
  } else if (appliesTo === "products" && parts[0]) {
    Object.assign(query, parts[0]);
  } else if (appliesTo === "categories" && parts[0]) {
    Object.assign(query, parts[0]);
  } else if (appliesTo === "brands" && parts[0]) {
    Object.assign(query, parts[0]);
  }

  const excludes = toIds(scope?.excludeProductIds);
  if (excludes.length > 0) {
    query._id = query._id
      ? { ...query._id, $nin: excludes }
      : { $nin: excludes };
  }

  return query;
}
