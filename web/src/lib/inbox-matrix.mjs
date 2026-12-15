// Inbox matrix: x is the match score (evaluation when there is one, else fit),
// y is the user's own formula, a weighted mean of per-criterion grades in 0..1.
// Each grade reuses core/inbox-rank.mjs's rules, so it agrees with fit.
import { currencyCode, locationClauses, parseMoney, titleClause } from "./core/inbox-rank.mjs";

export const CRITERIA = /** @type {const} */ (["title", "pay", "location", "fresh", "level"]);
export const DEFAULT_WEIGHTS = { title: 3, pay: 3, location: 2, fresh: 1, level: 2 };
/** An unknown criterion (no pay listed, no date) grades neutral, so missing data neither wins nor loses. */
const UNKNOWN = 0.5;
const clamp01 = (n) => Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;

/**
 * @param {{ title?: string, location?: string, pay?: string, age?: number | null, levelGap?: number | null, eligibility?: "ok" | "warn" | null }} row
 *   levelGap: positions below the target level (0 = on target, negative = above it).
 * @param {{ roles?: string[], places?: string[], wantsRemote?: boolean, payFloor?: number | null, currency?: string | null } | null} targets
 * @returns {Record<(typeof CRITERIA)[number], number | null>}
 */
export function gradeRow(row, targets) {
  const t = targets || {};
  const roles = t.roles || [];
  const title = roles.length ? (titleClause(row.title || "", roles)?.points ?? 0) / 3 : null;
  let pay = null;
  const money = t.payFloor ? parseMoney(row.pay) : null;
  const floorCurrency = currencyCode(t.currency);
  if (money && !(money.currency && floorCurrency && money.currency !== floorCurrency)) {
    // 80% of the floor grades 0, 120% grades 1.
    pay = clamp01((money.amount / t.payFloor - 0.8) / 0.4);
  }
  let location = null;
  if (row.location) {
    location = row.eligibility === "warn" ? 0 : locationClauses(row.location, { wantsRemote: !!t.wantsRemote, places: t.places || [] }).points > 0 ? 1 : 0.25;
  }
  const fresh = row.age == null ? null : clamp01(1 - row.age / 30);
  const level = row.levelGap == null ? null : row.levelGap > 0 ? 0 : row.levelGap === 0 ? 1 : 0.7;
  return { title, pay, location, fresh, level };
}

/** Weighted mean on 0..100; null when every weight is 0. */
export function formulaScore(grades, weights) {
  let sum = 0;
  let total = 0;
  for (const key of CRITERIA) {
    const w = Math.max(0, Number(weights?.[key]) || 0);
    sum += w * (grades[key] ?? UNKNOWN);
    total += w;
  }
  return total ? Math.round((sum / total) * 100) : null;
}

/**
 * Quadrant around a split point. The inbox holds the best fits, so a fixed
 * midpoint would put nearly every row in one corner: callers split at the medians.
 * @param {number} match @param {number} formula @param {{ match: number, formula: number }} [split]
 * @returns {"sweet" | "terms" | "wishlist" | "skip"}
 */
export function quadrant(match, formula, split = { match: 2.5, formula: 50 }) {
  const strong = match >= split.match;
  const wanted = formula >= split.formula;
  return strong ? (wanted ? "sweet" : "terms") : wanted ? "wishlist" : "skip";
}

/** @param {number[]} values @returns {number | null} */
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
