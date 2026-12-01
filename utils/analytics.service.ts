import { connection } from "../config/db.js";
import { Event } from "../models/Event.js";
import { DailyStats } from "../models/DailyStats.js";
import { VisitorDay } from "../models/VisitorDay.js";
import Product from "../models/Product.js";

/* ------------------------------- hot ------------------------------------- */

export interface HotItem {
  _id: string;
  title: string | null;
  image: string | null;
  score: number;
  counts: { view: number; cart_add: number; purchase: number; like: number };
  delta: number;
}

/**
 * Top N most-engaged items in the last `windowMs`. `delta` compares
 * the current window's score against the immediately previous window
 * of the same length — e.g. 15min vs. the 15min before that.
 */
export async function getHotRightNow(
  windowMs: number,
  limit: number,
): Promise<HotItem[]> {
  await connection();
  const now = Date.now();
  const currentSince = new Date(now - windowMs);
  const previousSince = new Date(now - 2 * windowMs);
  const previousUntil = new Date(now - windowMs);

  const [current, previous] = await Promise.all([
    Event.aggregate([
      {
        $match: {
          isBot: { $ne: true },
          timestamp: { $gte: currentSince },
          itemId: { $ne: null },
        },
      },
      {
        $group: {
          _id: "$itemId",
          view: { $sum: { $cond: [{ $eq: ["$eventType", "view"] }, 1, 0] } },
          cart_add: {
            $sum: { $cond: [{ $eq: ["$eventType", "cart_add"] }, 1, 0] },
          },
          purchase: {
            $sum: { $cond: [{ $eq: ["$eventType", "purchase"] }, 1, 0] },
          },
          like: { $sum: { $cond: [{ $eq: ["$eventType", "like"] }, 1, 0] } },
          score: { $sum: "$score" },
        },
      },
    ]),
    Event.aggregate([
      {
        $match: {
          isBot: { $ne: true },
          timestamp: { $gte: previousSince, $lt: previousUntil },
          itemId: { $ne: null },
        },
      },
      { $group: { _id: "$itemId", score: { $sum: "$score" } } },
    ]),
  ]);

  const previousMap = new Map(
    previous.map((p: any) => [String(p._id), Number(p.score) || 0]),
  );
  const top = current
    .sort((a: any, b: any) => (b.score || 0) - (a.score || 0))
    .slice(0, limit);

  if (top.length === 0) return [];

  const ids = top.map((t: any) => t._id);
  const products = await Product.find({ _id: { $in: ids } })
    .select("name images")
    .lean();
  const productMap = new Map(
    (products as any[]).map((p) => [String(p._id), p]),
  );

  return top.map((row: any) => {
    const p: any = productMap.get(String(row._id));
    const score = Number(row.score) || 0;
    const prev = previousMap.get(String(row._id)) ?? 0;
    return {
      _id: String(row._id),
      title: p?.name ?? null,
      image:
        Array.isArray(p?.images) && p.images.length > 0 ? p.images[0] : null,
      score,
      counts: {
        view: Number(row.view) || 0,
        cart_add: Number(row.cart_add) || 0,
        purchase: Number(row.purchase) || 0,
        like: Number(row.like) || 0,
      },
      delta: score - prev,
    };
  });
}

/* ---------------------------- visitor history ---------------------------- */

export interface HistoryPoint {
  period: string;
  visitors: number;
  newVisitors: number;
  returningVisitors: number;
  events: number;
  purchases: number;
  revenue: number;
}

type HistoryPeriod = "day" | "week" | "month";

function bucketKey(day: string, period: HistoryPeriod): string {
  if (period === "day") return day;
  const d = new Date(day + "T00:00:00Z");
  if (period === "week") {
    const dow = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() - (dow - 1));
    return d.toISOString().slice(0, 10);
  }
  return day.slice(0, 7);
}

/** The ordered bucket keys for the requested number of periods, newest last. */
function periodKeys(period: HistoryPeriod, range: number): string[] {
  const keys: string[] = [];
  const today = new Date();

  if (period === "day") {
    const base = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
    );
    for (let i = range - 1; i >= 0; i--) {
      const d = new Date(base);
      d.setUTCDate(d.getUTCDate() - i);
      keys.push(d.toISOString().slice(0, 10));
    }
    return keys;
  }

  if (period === "week") {
    const base = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()),
    );
    const dow = base.getUTCDay() || 7;
    base.setUTCDate(base.getUTCDate() - (dow - 1));
    for (let i = range - 1; i >= 0; i--) {
      const d = new Date(base);
      d.setUTCDate(d.getUTCDate() - i * 7);
      keys.push(d.toISOString().slice(0, 10));
    }
    return keys;
  }

  for (let i = range - 1; i >= 0; i--) {
    const d = new Date(
      Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1),
    );
    keys.push(d.toISOString().slice(0, 7));
  }
  return keys;
}

/**
 * Rolls up DailyStats into the requested period buckets.
 *
 * Visitors are unique users per bucket (from VisitorDay), not the sum of
 * per-day uniques. Summing daily visitors over a week would count a returning
 * visitor once per day.
 */
export async function getVisitorHistory(
  period: HistoryPeriod,
  range: number,
): Promise<{
  points: HistoryPoint[];
  totalVisitors: number;
  todayVisitors: number;
  weekVisitors: number;
  monthVisitors: number;
}> {
  await connection();

  const keys = periodKeys(period, range);
  if (keys.length === 0) {
    return {
      points: [],
      totalVisitors: 0,
      todayVisitors: 0,
      weekVisitors: 0,
      monthVisitors: 0,
    };
  }

  const firstKey = period === "month" ? `${keys[0]}-01` : keys[0];

  const [stats, visitorDays] = await Promise.all([
    DailyStats.find({ day: { $gte: firstKey } }).sort({ day: 1 }).lean(),
    VisitorDay.find({ day: { $gte: firstKey } }).select("day userId").lean(),
  ]);

  const buckets = new Map<string, HistoryPoint>();
  const visitorSets = new Map<string, Set<string>>();
  const rangeVisitors = new Set<string>();
  const todaySet = new Set<string>();
  const weekSet = new Set<string>();
  const monthSet = new Set<string>();
  const todayKey = new Date().toISOString().slice(0, 10);
  const weekStart = new Date(`${todayKey}T00:00:00Z`);
  weekStart.setUTCDate(weekStart.getUTCDate() - 6);
  const weekStartKey = weekStart.toISOString().slice(0, 10);
  const monthStart = new Date(`${todayKey}T00:00:00Z`);
  monthStart.setUTCDate(monthStart.getUTCDate() - 29);
  const monthStartKey = monthStart.toISOString().slice(0, 10);

  for (const key of keys) {
    buckets.set(key, {
      period: key,
      visitors: 0,
      newVisitors: 0,
      returningVisitors: 0,
      events: 0,
      purchases: 0,
      revenue: 0,
    });
    visitorSets.set(key, new Set());
  }

  for (const row of visitorDays as any[]) {
    const key = bucketKey(String(row.day), period);
    const set = visitorSets.get(key);
    if (set && row.userId) {
      const userId = String(row.userId);
      set.add(userId);
      rangeVisitors.add(userId);
      const day = String(row.day);
      if (day === todayKey) todaySet.add(userId);
      if (day >= weekStartKey) weekSet.add(userId);
      if (day >= monthStartKey) monthSet.add(userId);
    }
  }

  for (const s of stats as any[]) {
    const key = bucketKey(String(s.day), period);
    const point = buckets.get(key);
    if (!point) continue;

    point.newVisitors += Number(s.newVisitors) || 0;
    point.returningVisitors += Number(s.returningVisitors) || 0;
    point.events += Number(s.events) || 0;
    point.purchases += Number(s.eventCounts?.purchase) || 0;
    point.revenue += Number(s.revenue) || 0;
  }

  return {
    points: keys.map((key) => {
      const point = buckets.get(key)!;
      point.visitors = visitorSets.get(key)?.size ?? 0;
      return point;
    }),
    totalVisitors: rangeVisitors.size,
    todayVisitors: todaySet.size,
    weekVisitors: weekSet.size,
    monthVisitors: monthSet.size,
  };
}