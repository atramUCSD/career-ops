/**
 * company-intel.mjs — the pure half of /companies: keys, sanitizing, ratings,
 * the per-company aggregate, CSV export and the map's axes.
 *
 * Plain .mjs with no Node built-ins: the client view imports it (scores, CSV,
 * map axes) and node:test imports it directly.
 *
 * Researched fields are web data, untrusted and unverified. Nothing here feeds
 * them into the tracker, scoring or generated content; they are displayed and
 * exported only.
 */
import { normalizeTextKey } from "./core/normalize-text-key.mjs";

/** @typedef {"roleFit" | "interest" | "comp"} RatingKey */
/** @typedef {Record<RatingKey, number>} Weights */
/** @typedef {{ score: number, why: string }} AiRating */
/** @typedef {{ headline: string, date: string, url: string }} NewsItem */
/** @typedef {{ title: string, url: string }} IntelSource */
/**
 * @typedef {{
 *   name: string, industry: string, employees: string, hq: string, locations: string,
 *   website: string, linkedin: string, funding: string, ownership: "public" | "private" | "",
 *   customers: string, competitors: string[], founded: string, ceo: string,
 *   coreValues: string, coreProducts: string, news: NewsItem[], sources: IntelSource[],
 *   ai: { roleFit: AiRating | null, comp: AiRating | null },
 *   researchedAt: string, cli: string,
 * }} IntelRecord
 */
/** @typedef {{ interest?: number | null, roleFit?: number | null, comp?: number | null, notes?: string, board?: boolean }} UserEdits */
/** @typedef {{ name: string, intel?: IntelRecord, user?: UserEdits }} IntelEntry */
/** @typedef {{ version: 1, weights: Weights, companies: Record<string, IntelEntry> }} IntelFile */
/** @typedef {{ value: number, from: "you" | "ai" }} EffectiveRating */
/** @typedef {Record<RatingKey, EffectiveRating | null>} EffectiveRatings */
/**
 * @typedef {{
 *   key: string, name: string, inTracker: number, openRoles: number, watched: boolean, board: boolean,
 *   jobs: { url: string, role: string }[], locations: string[], statuses: string[],
 *   bestScore: number | null, postingPay: string | null, intel: IntelRecord | null, user: UserEdits,
 * }} CompanyRow
 */
/** @typedef {{ company?: string, role?: string, url?: string, status?: string, score?: string, report?: string }} TrackerInput */
/** @typedef {{ company?: string, role?: string, url?: string, location?: string, compensation?: string }} InboxInput */
/** @typedef {{ applications?: TrackerInput[], inbox?: InboxInput[], watched?: string[], store?: Partial<IntelFile> | null }} AggregateInput */
/**
 * @typedef {{
 *   id: "roleFit" | "interest" | "comp" | "score" | "openRoles" | "employees" | "founded",
 *   label: string, get: (row: CompanyRow, weights?: Partial<Weights>) => number | null,
 *   domain: [number, number] | null, log?: boolean, fromZero?: boolean,
 * }} MapAxis
 */

/** @type {RatingKey[]} */
export const RATING_KEYS = ["roleFit", "interest", "comp"];

/** Shared object: copy it (`{ ...DEFAULT_WEIGHTS }`) before mutating. @type {Weights} */
export const DEFAULT_WEIGHTS = { roleFit: 2, interest: 2, comp: 1 };

export const SHEET_HEADERS = [
  "Company", "Industry", "# Employees", "Headquarters", "Locations", "Website", "LinkedIn",
  "Funding", "Private/Public", "Customers/Partners", "Competitors", "Referral?", "Founded",
  "Job", "Job", "Job", "Job",
  "Industry/Role Fit (Company Desire for Me Level)", "Personal Fulfillment/Interest Rating",
  "Compensation Rating", "Score", "CEO", "Core Values", "Core Products", "Recent company news",
];

const LEGAL_SUFFIXES = new Set(["inc", "llc", "ltd", "corp", "corporation", "co", "gmbh", "pbc", "plc", "sa", "ag", "bv"]);
// Placeholders the tracker and boards use for an employer they will not name.
const WITHHELD = new Set(["confidential", "confidentialemployer", "confidentialcompany", "undisclosed", "undisclosedcompany", "unknown", "na"]);

/**
 * @param {unknown} name
 * @returns {string}
 */
export function companyKey(name) {
  let s = String(name ?? "").trim();
  for (;;) {
    // A separator is required before the suffix so "Costco" and "Visa" keep theirs.
    const m = /[\s,]+([\p{L}.]+)[\s,.]*$/u.exec(s);
    if (!m || m.index === 0 || !LEGAL_SUFFIXES.has(m[1].replace(/\./g, "").toLowerCase())) break;
    s = s.slice(0, m.index);
  }
  const key = normalizeTextKey(s);
  return WITHHELD.has(key) ? "" : key;
}

// Bidi overrides and zero-width characters are stripped too: this is web text
// rendered in the user's table.
const CONTROL = /[\p{Cc}​-‏‪-‮⁠-⁩﻿]+/gu;

/**
 * @param {unknown} v
 * @param {number} [max]
 */
function cleanText(v, max = 200) {
  if (typeof v === "number" && Number.isFinite(v)) v = String(v);
  if (typeof v !== "string") return "";
  const s = v.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  // Cut at the last word boundary that fits, so a capped reason reads as cut, not misspelt.
  const head = [...s].slice(0, max - 1).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > max * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** @param {unknown} v */
function safeUrl(v) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > 2048) return "";
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
  } catch {
    return "";
  }
}

/** @param {unknown} v */
function toScore(v) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : null;
}

/** @param {unknown} v @returns {AiRating | null} */
function aiRating(v) {
  const r = typeof v === "number" ? { score: v } : v && typeof v === "object" ? /** @type {any} */ (v) : null;
  const n = r ? toScore(r.score) : null;
  return n == null ? null : { score: Math.min(5, Math.max(1, n)), why: cleanText(r.why, 200) };
}

/** @param {unknown} v */
function asList(v) {
  return Array.isArray(v) ? v : [];
}

/**
 * @param {unknown} raw
 * @param {{ now?: string, cli?: string }} [opts]
 * @returns {IntelRecord | null}
 */
export function sanitizeIntel(raw, { now = new Date().toISOString(), cli = "" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = /** @type {Record<string, any>} */ (raw);

  const competitorList = typeof r.competitors === "string" ? r.competitors.split(/[,;\n]/) : asList(r.competitors);
  const competitors = [...new Set(
    competitorList.map((c) => cleanText(c && typeof c === "object" ? c.name : c)).filter(Boolean),
  )].slice(0, 10);

  const news = asList(r.news)
    .filter((n) => n && typeof n === "object")
    .map((n) => ({ headline: cleanText(n.headline ?? n.title), date: cleanText(n.date, 40), url: safeUrl(n.url) }))
    .filter((n) => n.headline)
    .slice(0, 5);

  const seen = new Set();
  const sources = asList(r.sources)
    .map((s) => (typeof s === "string" ? { title: "", url: safeUrl(s) } : { title: cleanText(s?.title), url: safeUrl(s?.url) }))
    .filter((s) => s.url && !seen.has(s.url) && seen.add(s.url))
    .slice(0, 8);

  const ownershipText = cleanText(r.ownership).toLowerCase();
  const ai = r.ai && typeof r.ai === "object" ? r.ai : {};

  /** @type {IntelRecord} */
  const record = {
    name: cleanText(r.name),
    industry: cleanText(r.industry),
    employees: cleanText(r.employees),
    hq: cleanText(r.hq),
    locations: cleanText(Array.isArray(r.locations) ? r.locations.join(", ") : r.locations),
    website: safeUrl(r.website),
    linkedin: safeUrl(r.linkedin),
    funding: cleanText(r.funding),
    ownership: ownershipText.startsWith("public") ? "public" : ownershipText.startsWith("private") ? "private" : "",
    customers: cleanText(Array.isArray(r.customers) ? r.customers.join(", ") : r.customers, 600),
    competitors,
    founded: cleanText(r.founded),
    ceo: cleanText(r.ceo),
    coreValues: cleanText(r.coreValues, 600),
    coreProducts: cleanText(r.coreProducts, 600),
    news,
    sources,
    ai: { roleFit: aiRating(ai.roleFit), comp: aiRating(ai.comp) },
    researchedAt: cleanText(now, 40),
    cli: cleanText(cli, 40),
  };

  const usable = Object.entries(record).some(([k, v]) => {
    if (k === "name" || k === "researchedAt" || k === "cli") return false;
    if (k === "ai") return v.roleFit || v.comp;
    return Array.isArray(v) ? v.length > 0 : Boolean(v);
  });
  return usable ? record : null;
}

/**
 * @param {unknown} raw
 * @returns {UserEdits | null}
 */
export function sanitizeUserEdits(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = /** @type {Record<string, unknown>} */ (raw);
  /** @type {UserEdits} */
  const out = {};
  for (const k of RATING_KEYS) {
    if (!(k in r)) continue;
    const v = r[k];
    if (v === null || v === "") {
      out[k] = null;
      continue;
    }
    const n = toScore(v);
    // Out of range is refused rather than clamped: a 0 from a buggy control must not become a 1.
    if (n != null && n >= 1 && n <= 5) out[k] = n;
  }
  if (typeof r.notes === "string") {
    out.notes = r.notes.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]/gu, "").trim().slice(0, 1000);
  }
  if (typeof r.board === "boolean") out.board = r.board;
  return Object.keys(out).length ? out : null;
}

/** @param {unknown} v */
const isRating = (v) => typeof v === "number" && v >= 1 && v <= 5;

/**
 * @param {IntelRecord | null | undefined} intel
 * @param {UserEdits | null | undefined} user
 * @returns {EffectiveRatings}
 */
export function effectiveRatings(intel, user) {
  /** @param {"roleFit" | "comp" | "interest"} k @returns {EffectiveRating | null} */
  const pick = (k) => {
    const mine = user?.[k];
    if (isRating(mine)) return { value: /** @type {number} */ (mine), from: "you" };
    const ai = k === "interest" ? null : intel?.ai?.[k];
    return ai && isRating(ai.score) ? { value: ai.score, from: "ai" } : null;
  };
  return { roleFit: pick("roleFit"), interest: pick("interest"), comp: pick("comp") };
}

/**
 * @param {Partial<Record<RatingKey, EffectiveRating | number | null>>} ratings
 * @param {Partial<Weights> | null | undefined} [weights]
 * @returns {number | null}
 */
export function compositeScore(ratings, weights) {
  let sum = 0;
  let total = 0;
  for (const k of RATING_KEYS) {
    const r = ratings?.[k];
    const value = typeof r === "number" ? r : r?.value;
    if (!isRating(value)) continue;
    const w = Number(weights?.[k] ?? DEFAULT_WEIGHTS[k]);
    const weight = Number.isFinite(w) ? Math.max(0, w) : DEFAULT_WEIGHTS[k];
    sum += weight * ((/** @type {number} */ (value) - 1) / 4);
    total += weight;
  }
  return total > 0 ? Math.round((sum / total) * 100) : null;
}

/** "4.2/5", "**4.2/5**" -> 4.2; anything without a 0..5 number -> null. @param {unknown} s */
function trackerScore(s) {
  const m = /\d+(?:\.\d+)?/.exec(String(s ?? ""));
  const n = m ? Number(m[0]) : NaN;
  return n >= 0 && n <= 5 ? n : null;
}

/** The tracker's URL column may hold a markdown link. @param {unknown} v */
function jobUrl(v) {
  const s = String(v ?? "").trim();
  const m = /\]\((https?:\/\/[^)\s]+)\)/.exec(s);
  return safeUrl(m ? m[1] : s);
}

/**
 * @param {AggregateInput} input
 * @returns {CompanyRow[]}
 */
export function aggregateCompanies({ applications = [], inbox = [], watched = [], store } = {}) {
  /** @type {Map<string, CompanyRow & { rank: number, jobUrls: Set<string>, locationKeys: Set<string> }>} */
  const rows = new Map();
  // rank: 0 store, 1 tracker, 2 inbox, 3 watched. A lower rank names the row.
  /** @param {unknown} rawName @param {number} rank @param {string} [givenKey] */
  const rowFor = (rawName, rank, givenKey) => {
    const name = cleanText(rawName);
    const key = givenKey ?? companyKey(name);
    if (!key) return null;
    let row = rows.get(key);
    if (!row) {
      row = {
        // A nameless store entry ranks last so any named source can name the row.
        key, name: name || key, rank: name ? rank : 4, inTracker: 0, openRoles: 0, watched: false, board: false,
        jobs: [], locations: [], statuses: [], bestScore: null, postingPay: null, intel: null, user: {},
        jobUrls: new Set(), locationKeys: new Set(),
      };
      rows.set(key, row);
    } else if (name && rank < row.rank) {
      row.name = name;
      row.rank = rank;
    }
    return row;
  };
  /** @param {NonNullable<ReturnType<typeof rowFor>>} row @param {unknown} url @param {unknown} role */
  const addJob = (row, url, role) => {
    const u = jobUrl(url);
    if (u && row.jobUrls.has(u)) return;
    if (u) row.jobUrls.add(u);
    if (row.jobs.length < 4) row.jobs.push({ url: u, role: cleanText(role) });
  };

  for (const [key, entry] of Object.entries(store?.companies ?? {})) {
    if (!key || !entry || typeof entry !== "object") continue;
    const row = rowFor(entry.name, 0, key);
    if (!row) continue;
    row.intel = entry.intel ?? null;
    row.user = entry.user ?? {};
    row.board = entry.user?.board === true;
  }
  for (const app of applications) {
    const row = rowFor(app?.company, 1);
    if (!row) continue;
    row.inTracker++;
    const status = cleanText(app.status);
    if (status && !row.statuses.includes(status)) row.statuses.push(status);
    const score = trackerScore(app.score);
    if (score != null && (row.bestScore == null || score > row.bestScore)) row.bestScore = score;
    addJob(row, app.url, app.role);
  }
  for (const job of inbox) {
    const row = rowFor(job?.company, 2);
    if (!row) continue;
    row.openRoles++;
    addJob(row, job.url, job.role);
    const location = cleanText(job.location);
    const lk = normalizeTextKey(location);
    if (lk && row.locations.length < 5 && !row.locationKeys.has(lk)) {
      row.locationKeys.add(lk);
      row.locations.push(location);
    }
    const pay = cleanText(job.compensation);
    if (pay && !row.postingPay) row.postingPay = pay;
  }
  for (const name of watched) {
    const row = rowFor(name, 3);
    if (row) row.watched = true;
  }

  return [...rows.values()]
    .map(({ rank, jobUrls, locationKeys, ...row }) => row)
    .sort((a, b) =>
      Number(b.board) - Number(a.board)
      || (b.openRoles + b.inTracker) - (a.openRoles + a.inTracker)
      || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/** @param {unknown} v */
function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const OWNERSHIP_LABEL = { public: "Public", private: "Private", "": "" };

/**
 * @param {CompanyRow[]} rows
 * @param {Partial<Weights> | null | undefined} [weights]
 * @returns {string}
 */
export function toCsv(rows, weights) {
  const lines = [SHEET_HEADERS.map(csvCell).join(",")];
  for (const row of rows) {
    const i = row.intel;
    const eff = effectiveRatings(i, row.user);
    const jobs = [0, 1, 2, 3].map((n) => {
      const j = row.jobs[n];
      return j ? [j.url, j.role].filter(Boolean).join("\n") : "";
    });
    const news = (i?.news ?? [])
      .map((n) => [n.date, n.headline].filter(Boolean).join(" ") + (n.url ? ` (${n.url})` : ""))
      .join("\n");
    const cells = [
      row.name, i?.industry, i?.employees, i?.hq, i?.locations || row.locations.join("; "),
      i?.website, i?.linkedin, i?.funding, OWNERSHIP_LABEL[i?.ownership ?? ""] ?? "", i?.customers,
      (i?.competitors ?? []).join(", "), "", i?.founded,
      ...jobs,
      eff.roleFit?.value, eff.interest?.value, eff.comp?.value, compositeScore(eff, weights),
      i?.ceo, i?.coreValues, i?.coreProducts, news,
    ];
    lines.push(cells.map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * @param {unknown} text
 * @returns {number | null}
 */
export function parseHeadcount(text) {
  if (typeof text === "number") return Number.isFinite(text) && text > 0 ? text : null;
  const s = String(text ?? "").toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  // \b after the unit so "500 members" is not read as 500 million.
  const NUM = String.raw`(\d+(?:\.\d+)?)\s*(?:([km])\b)?`;
  const m = new RegExp(String.raw`${NUM}(?:\s*(?:-|–|—|to)\s*${NUM})?`).exec(s);
  if (!m) return null;
  /** @param {string} n @param {string | undefined} unit */
  const value = (n, unit) => Number(n) * (unit === "k" ? 1e3 : unit === "m" ? 1e6 : 1);
  const lo = value(m[1], m[2]);
  const n = m[3] ? Math.floor((lo + value(m[3], m[4])) / 2) : lo;
  return n > 0 ? n : null;
}

/** @param {unknown} text */
function foundedYear(text) {
  const m = /\b(1[5-9]\d{2}|20\d{2})\b/.exec(String(text ?? ""));
  return m ? Number(m[1]) : null;
}

/** @param {CompanyRow} row @param {"roleFit" | "interest" | "comp"} k */
const ratingOf = (row, k) => effectiveRatings(row.intel, row.user)[k]?.value ?? null;

/** @type {MapAxis[]} */
export const MAP_AXES = [
  { id: "roleFit", label: "Role fit", get: (row) => ratingOf(row, "roleFit"), domain: [1, 5] },
  { id: "interest", label: "Interest", get: (row) => ratingOf(row, "interest"), domain: [1, 5] },
  { id: "comp", label: "Compensation", get: (row) => ratingOf(row, "comp"), domain: [1, 5] },
  { id: "score", label: "Score", get: (row, weights) => compositeScore(effectiveRatings(row.intel, row.user), weights), domain: [0, 100] },
  { id: "openRoles", label: "Open roles", get: (row) => row.openRoles, domain: null, fromZero: true },
  { id: "employees", label: "Employees", get: (row) => parseHeadcount(row.intel?.employees), domain: null, log: true },
  { id: "founded", label: "Founded", get: (row) => foundedYear(row.intel?.founded), domain: null },
];

const compactNumber = new Intl.NumberFormat("en", { notation: "compact" });

/**
 * Map one axis onto pixels [from, to] for the plotted values.
 * `gap` is the pixel distance between neighbouring ticks.
 * @param {MapAxis} axis
 * @param {number[]} values
 * @param {number} from
 * @param {number} to
 * @returns {{ at: (v: number) => number, ticks: number[], label: (v: number) => string, gap: number }}
 */
export function mapScale(axis, values, from, to) {
  /** @param {number} v */
  const f = (v) => (axis.log ? Math.log10(Math.max(1, v)) : v);
  let [lo, hi] = axis.domain ?? [Math.min(...values), Math.max(...values)];
  /** @type {number[]} */
  let ticks;
  if (axis.log) {
    if (lo === hi) [lo, hi] = [lo / 10, hi * 10];
    ticks = [];
    for (let e = Math.ceil(f(lo)); e <= Math.floor(f(hi)); e++) ticks.push(10 ** e);
    // A range inside one decade ("51-200" to "201-500") has no power of ten to mark: label its ends.
    if (ticks.length < 2) ticks = [lo, hi];
  } else if (!axis.domain) {
    // The auto-ranged linear axes count whole things (open roles, founding years):
    // whole-number ticks on a 1-2-5 step, never "0.8 open roles".
    if (axis.fromZero) lo = Math.min(0, lo);
    if (lo === hi) [lo, hi] = axis.fromZero ? [0, Math.max(1, hi)] : [lo - 1, hi + 1];
    const raw = (hi - lo) / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = Math.max(1, [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    ticks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + i * step);
  } else if (hi - lo <= 5) {
    ticks = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  } else {
    ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4);
  }
  const a = f(lo), b = f(hi);
  // 5% inset so edge bubbles are not cut by the plot frame.
  const pad = (b - a) * 0.05;
  /** @param {number} v */
  const at = (v) => from + ((f(v) - a + pad) / (b - a + 2 * pad)) * (to - from);
  /** @param {number} v */
  const label = (v) => (axis.log ? compactNumber.format(v) : String(Math.round(v)));
  const gap = ticks.length > 1 ? Math.abs(at(ticks[1]) - at(ticks[0])) : Math.abs(to - from) / 4;
  return { at, ticks, label, gap };
}
