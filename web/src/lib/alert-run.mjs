// alert-run.mjs — how far the inbox has moved since an alert mail was built.
//
// Every dashboard link in the alert mail carries ?run=<id>, the ISO time the
// mail was composed, and data/alert-state.json keeps the pending URLs of the
// last runs under that id (notify-email.mjs RUN_SNAPSHOTS). Diffing that
// snapshot against pipeline.md now tells the reader of an older mail what it no
// longer shows, and a focused posting that left is explained from
// data/pruned-log.tsv. The diff is of URLs, so it counts a row scored or
// skipped on the dashboard as left, the same as one the prune moved.

const PENDING_ITEM_RE = /^-\s\[ \]\s+(https?:\/\/\S+)/;
const PROCESSED_RE = /^##\s+(Procesadas|Processed)\s*$/i;

/**
 * Pending posting URLs in pipeline.md, by the rule of swarm.mjs
 * parsePendingRows, which is what the mail's model reads.
 * @param {string} text
 * @returns {string[]}
 */
export function pendingUrls(text) {
  const urls = [];
  let processed = false;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (/^##\s/.test(line)) processed = PROCESSED_RE.test(line);
    if (processed) continue;
    const m = PENDING_ITEM_RE.exec(line);
    if (m) urls.push(m[1]);
  }
  return urls;
}

/**
 * The newest pruned-log.tsv entry for `url` (columns: at, kind, url, company,
 * role, reason), or null when the prune never moved it.
 * @param {string} tsv
 * @param {string} url
 * @returns {{ at: string, reason: string } | null}
 */
export function prunedEntry(tsv, url) {
  let found = null;
  for (const line of String(tsv ?? "").split(/\r?\n/).slice(1)) {
    const [at, kind, u, , , reason] = line.split("\t");
    if (u === url) found = { at, reason: reason || kind };
  }
  return found;
}

/**
 * @typedef {{ builtAt: string, known: boolean, stale: boolean, arrived: number, left: number, focusLeft: { at: string, reason: string } | null }} AlertRunNote
 *
 * @param {{ run: string, focus?: string, state: { lastRun?: string | null, runs?: { id: string, pending: string[] }[] } | null, pending: string[], prunedTsv?: string }} input
 * @returns {AlertRunNote | null} null when there is nothing to say: no run, or
 *   a snapshot that still matches and no focused posting that left
 */
export function alertRunNote({ run, focus = "", state, pending, prunedTsv = "" }) {
  if (!run || Number.isNaN(Date.parse(run))) return null;
  const now = new Set(pending);
  const focusLeft = focus && !now.has(focus) ? prunedEntry(prunedTsv, focus) : null;
  const snap = state?.runs?.find((r) => r.id === run);
  if (!snap) {
    // A test or dry-run mail stores no snapshot, and the oldest age out. Only an
    // id older than the last alert says this mail has been superseded.
    const stale = Boolean(state?.lastRun && run < state.lastRun);
    return stale || focusLeft ? { builtAt: run, known: false, stale, arrived: 0, left: 0, focusLeft } : null;
  }
  const then = new Set(snap.pending);
  const arrived = [...now].filter((u) => !then.has(u)).length;
  const left = [...then].filter((u) => !now.has(u)).length;
  return arrived + left || focusLeft ? { builtAt: run, known: true, stale: run < (state?.lastRun ?? ""), arrived, left, focusLeft } : null;
}
