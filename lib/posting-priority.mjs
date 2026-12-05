/**
 * posting-priority.mjs — order postings by expected value over cells.
 *
 *   priority = Σ_cell P(cell) · [P(callback | cell, Global) · U(cell) − C(cell)]
 *
 * P(callback) is logistic: the cell's rate (learned Beta posterior when there
 * is one, else the template) in logit space plus a slope on Global − 3. The
 * 1-5 Global passes through untouched; priority only orders work.
 */
import { recommendationFor } from './score-action.mjs';
import { classify, featuresFor } from './posting-class.mjs';

const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const logit = (p) => Math.log(p / (1 - p));

/** Template callback rate for a cell at Global 3. */
export function templateRate(values, matrix) {
  const cb = matrix.callback;
  let x = cb.base_logit;
  for (const [axis, v] of Object.entries(values)) x += cb.offsets?.[axis]?.[v] ?? 0;
  return sigmoid(x);
}

export function callbackRate(cell, values, global, matrix) {
  const learned = matrix.learned?.[cell]?.rate;
  const rate = Number.isFinite(learned) && learned > 0 && learned < 1 ? learned : templateRate(values, matrix);
  return sigmoid(logit(rate) + matrix.callback.fit_slope * (global - 3));
}

function product(table, values) {
  let out = 1;
  for (const [axis, v] of Object.entries(values)) out *= table?.[axis]?.[v] ?? 1;
  return out;
}

function sum(table, values) {
  let out = 0;
  for (const [axis, v] of Object.entries(values)) out += table?.[axis]?.[v] ?? 0;
  return out;
}

export function priorityFor(classification, global, matrix) {
  return classification.cells.reduce(
    (ev, c) => ev + c.p * (callbackRate(c.cell, c.values, global, matrix) * product(matrix.utility, c.values) - sum(matrix.cost, c.values)),
    0,
  );
}

/** The ghost gate: a likely ghost, or a long-lived posting that says it is evergreen. */
export function isSuspicious(classification, signals, matrix) {
  if ((classification.marginals.intent?.ghost ?? 0) >= matrix.ghost_gate) return true;
  return signals.includes('long_lived') && signals.includes('evergreen_declared');
}

/** Signals ranked by how much they pushed the leading cell, strongest first. */
function topSignals(classification, n = 3) {
  const lead = classification.cells[0].values;
  const totals = new Map();
  for (const [axis, value] of Object.entries(lead)) {
    for (const [sig, llr] of Object.entries(classification.contributions[axis][value])) {
      totals.set(sig, (totals.get(sig) ?? 0) + llr);
    }
  }
  return [...totals].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, n).map(([signal, llr]) => ({ signal, llr }));
}

/**
 * One posting, end to end.
 * @param {object} posting see featuresFor; plus `global` (1-5) and optional `hardStop`
 */
export function explainPosting(posting, matrix) {
  const signals = featuresFor(posting, matrix);
  const classification = classify(signals, matrix);
  const global = Number(posting.global);
  const suspicious = isSuspicious(classification, signals, matrix);
  return {
    company: posting.company,
    global: Number.isFinite(global) ? global : null,
    signals,
    marginals: classification.marginals,
    topCells: classification.cells.slice(0, 3).map(({ cell, p }) => ({ cell, p })),
    entropy: classification.entropy,
    priority: Number.isFinite(global) ? priorityFor(classification, global, matrix) : null,
    suspicious,
    recommendation: Number.isFinite(global) ? recommendationFor(global, { hardStop: !!posting.hardStop, suspicious }) : null,
    why: topSignals(classification),
  };
}

/**
 * Sort by priority (ties on Global), keeping at most `cap` per company at the
 * top; the overflow follows in the same order, flagged `capped`.
 */
export function rankPostings(explained, cap) {
  const sorted = [...explained].sort((a, b) => (b.priority ?? -Infinity) - (a.priority ?? -Infinity) || (b.global ?? 0) - (a.global ?? 0));
  const seen = new Map();
  const head = [];
  const tail = [];
  for (const row of sorted) {
    const key = String(row.company ?? '').trim().toLowerCase();
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    (n > cap ? tail : head).push(n > cap ? { ...row, capped: true } : row);
  }
  return [...head, ...tail];
}

/**
 * Per-cell Beta-binomial calibration with soft counts. Each row spreads one
 * outcome over its cell distribution: a callback adds to alpha, a rejection to
 * beta, and silence adds to beta only as much as its age has made it count
 * (censored: 1 − 0.5^(age / half-life)). The prior is the template rate with
 * strength `prior_strength`, so a 1-for-1 cell stays near its default.
 * @param {Array<{ cells: Array<{ cell: string, values: object, p: number }>, outcome: 'callback'|'rejected'|'silent', ageDays?: number }>} rows
 */
export function calibrate(rows, matrix) {
  const { prior_strength: k, silence_half_life_days: half } = matrix.calibration;
  const acc = new Map();
  for (const row of rows) {
    const no = row.outcome === 'rejected' ? 1 : row.outcome === 'silent' ? 1 - 0.5 ** ((row.ageDays ?? 0) / half) : 0;
    const yes = row.outcome === 'callback' ? 1 : 0;
    for (const c of row.cells) {
      const a = acc.get(c.cell) ?? { values: c.values, alpha: 0, beta: 0, n: 0 };
      a.alpha += c.p * yes;
      a.beta += c.p * no;
      a.n += c.p;
      acc.set(c.cell, a);
    }
  }
  const cells = {};
  for (const [cell, a] of acc) {
    const m = templateRate(a.values, matrix);
    cells[cell] = {
      alpha: a.alpha,
      beta: a.beta,
      n: a.n,
      rate: (k * m + a.alpha) / (k + a.alpha + a.beta),
    };
  }
  return { cells };
}
