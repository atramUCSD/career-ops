/**
 * Per-provider field fill rates, and a warning when one drops.
 *
 * A board that changes its markup or API rarely fails outright. More often the
 * provider keeps returning postings with a field quietly blank: every location
 * empty after a template change, every date gone after an API version bump.
 * The zero-jobs and partial-read checks in scan.mjs cannot see that, because
 * the board still answers with jobs. This module counts, per provider, how many
 * postings carry each field, keeps one row per (run, provider, field) in
 * data/field-fill.tsv, and compares the run against that provider's own recent
 * runs. A field a provider never supplies (Greenhouse list rows without a
 * description) has a low baseline and never warns; only a drop does.
 */
import { existsSync, mkdirSync, readFileSync } from 'fs';
import path from 'path';
import { appendLedgerRows } from '../tracker-utils.mjs';

export const FILL_FIELDS = ['title', 'url', 'location', 'description', 'postedAt'];
export const FIELD_FILL_HEADER = 'timestamp\tprovider\tfield\tjobs\tfilled\n';

// A run or a baseline run below MIN_JOBS postings is too small to judge: a
// `--company` run that touched two boards would swing the rate on a handful of
// rows. The baseline is the median of the last BASELINE_RUNS qualifying runs,
// so one odd run neither raises nor sinks it.
export const MIN_JOBS = 20;
export const MIN_BASELINE_RUNS = 3;
export const BASELINE_RUNS = 5;
// Warn when a field that was usually there (baseline at least MIN_BASELINE)
// fell by DROP or more, in absolute share of postings.
export const MIN_BASELINE = 0.5;
export const DROP = 0.3;

function isFilled(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  return String(value).trim() !== '';
}

/**
 * Count one posting into `counts` (Map provider -> { jobs, filled: {field: n} }).
 * @param {Map<string, {jobs: number, filled: Record<string, number>}>} counts
 * @param {string} provider
 * @param {Record<string, unknown>} job
 */
export function countFill(counts, provider, job) {
  let c = counts.get(provider);
  if (!c) {
    c = { jobs: 0, filled: Object.fromEntries(FILL_FIELDS.map((f) => [f, 0])) };
    counts.set(provider, c);
  }
  c.jobs++;
  for (const f of FILL_FIELDS) if (isFilled(job?.[f])) c.filled[f]++;
}

/** Rows for data/field-fill.tsv, one per (provider, field). */
export function fillRows(counts, timestamp) {
  const rows = [];
  for (const [provider, c] of counts) {
    for (const f of FILL_FIELDS) rows.push({ timestamp, provider, field: f, jobs: c.jobs, filled: c.filled[f] });
  }
  return rows;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Fields whose fill rate this run fell well below the provider's recent median.
 * @param {Map<string, {jobs: number, filled: Record<string, number>}>} counts - this run
 * @param {Array<{provider: string, field: string, jobs: number, filled: number}>} history - earlier rows, oldest first
 * @returns {Array<{provider: string, field: string, now: number, before: number, jobs: number}>}
 */
export function fillDrops(counts, history) {
  const past = new Map();
  for (const r of history) {
    if (r.jobs < MIN_JOBS) continue;
    const key = `${r.provider}\t${r.field}`;
    if (!past.has(key)) past.set(key, []);
    past.get(key).push(r.filled / r.jobs);
  }
  const drops = [];
  for (const [provider, c] of counts) {
    if (c.jobs < MIN_JOBS) continue;
    for (const field of FILL_FIELDS) {
      const rates = (past.get(`${provider}\t${field}`) || []).slice(-BASELINE_RUNS);
      if (rates.length < MIN_BASELINE_RUNS) continue;
      const before = median(rates);
      const now = c.filled[field] / c.jobs;
      if (before >= MIN_BASELINE && before - now >= DROP) drops.push({ provider, field, now, before, jobs: c.jobs });
    }
  }
  return drops;
}

// ponytail: reads the whole ledger each run (~5 rows per provider per run, so
// a few MB a year); trim to a tail read if scan start-up ever notices it.
export function loadFieldFill(filePath) {
  if (!existsSync(filePath)) return [];
  const rows = [];
  for (const line of readFileSync(filePath, 'utf-8').split('\n').slice(1)) {
    const [timestamp, provider, field, jobs, filled] = line.trim().split('\t');
    if (!filled) continue;
    rows.push({ timestamp, provider, field, jobs: Number(jobs), filled: Number(filled) });
  }
  return rows;
}

export function appendFieldFill(rows, filePath) {
  if (rows.length === 0) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const header = existsSync(filePath) ? '' : FIELD_FILL_HEADER;
  appendLedgerRows(filePath, header + rows.map((r) => [r.timestamp, r.provider, r.field, r.jobs, r.filled].join('\t')).join('\n') + '\n');
}
