#!/usr/bin/env node
/**
 * prune-pipeline.mjs — keep data/pipeline.md to postings you can actually apply to.
 *
 * THE PROBLEM
 * A posting can die after it reaches the pipeline. Nothing walked back and
 * removed it, so a dead role sat in "Pending" forever and got picked up by the
 * next `/career-ops pipeline` run — a full evaluation, a report, sometimes a
 * PDF, all for a job that closed months ago. The same is true of postings that
 * are still technically live but were posted two years ago: they are open in
 * the ATS and closed in practice, and an application against one is unlikely to
 * reach a recruiter.
 *
 * WHAT THIS DOES
 * Two independent prunes, both moving entries from "Pending" to "Processed"
 * with the reason written on the line:
 *
 *   - EXPIRED (always): every URL recorded in data/expired-jobs.md. That file is
 *     the memory — whichever path confirmed the death (a scan, a standalone
 *     check-liveness run) wrote it there, and this consumes it. Nothing here
 *     re-checks liveness; a URL is dead because the log says it was confirmed
 *     dead, which keeps this script offline and instant.
 *   - STALE (--stale <days>, opt-in): entries whose `posted:` date is older than
 *     N days. This is a judgement call about response odds, not a fact about the
 *     posting, so it never runs unless you ask for it and name the threshold.
 *   - LOCATION (--location, opt-in): entries that fail portals.yml's
 *     location_filter as it stands now. scan.mjs applies the filter only at
 *     admission, so rows found before a narrowing would otherwise stay forever.
 *   - AGED (--max-age <days>, opt-in): entries first seen (scan-history.tsv)
 *     more than N days ago. The inbox is a short-lived feed: what the user wants
 *     to keep goes on the shortlist or gets evaluated, the rest ages out.
 *
 * A stale, location or aged row also gets a `cooldown:` row in scan-history.tsv,
 * so `recheck_after_days` cannot hand the posting back to the next scan.
 *
 * Stale, location and aged never touch a URL on the inbox shortlist
 * (data/ui-state.json). Expired always applies: a dead posting is a fact.
 *
 * The moved line keeps its URL in the plain `- [x] {url}` form rather than the
 * struck-through `~~{url}~~` the mode docs once suggested, because scan.mjs's
 * dedup reads `- [\[ x]\] (https?://\S+)` — a strikethrough would hide the URL
 * from that regex and let the next scan re-add the posting as a fresh find.
 *
 * Run: node prune-pipeline.mjs [--dry-run] [--stale <days>] [--location] [--max-age <days>]
 *   CAREER_OPS_PIPELINE overrides the pipeline path (same env var scan.mjs uses).
 */

import { appendFileSync, existsSync, readFileSync } from 'fs';
import { parseExpiredLog, EXPIRED_LOG_PATH } from './expired-log.mjs';
import { appendToScanHistory, buildLocationFilter, normalizeUrlForDedup, unescapeMarkdownField } from './scan.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { withPipelineLock } from './pipeline-lock.mjs';
import { writeFileAtomic } from './tracker-utils.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { localToday } from './lib/local-today.mjs';
import { OBSERVATIONAL_SCAN_HISTORY_STATUSES, forEachScanHistoryLine, scanHistoryCell } from './lib/scan-history-columns.mjs';
import { fitTargetsFromProfile, scorePosting } from './lib/inbox-rank.mjs';
import { cachedJd } from './lib/jd-cache.mjs';
import { getProfilePath } from './path-resolver.mjs';
import { parseInbox } from './web/src/lib/pipeline-table.mjs';
import { fitBand } from './web/src/lib/inbox-bands.mjs';

const PIPELINE_PATH = process.env.CAREER_OPS_PIPELINE || 'data/pipeline.md';
// One line per entry a prune moved out of Pending, so the alert digest can say
// what left the inbox and why (notify-email.mjs). Append-only.
export const PRUNED_LOG_HEADER = 'at\tkind\turl\tcompany\trole\treason';

/** Company and role of each Pending line, by URL. */
function pendingCells(text) {
  const byUrl = new Map();
  for (const line of text.split('\n')) {
    const m = /^- \[ \] (\S+) \| ([^|]*) \| ([^|]*)/.exec(line.trim());
    if (m) byUrl.set(m[1], { company: unescapeMarkdownField(m[2].trim()), role: unescapeMarkdownField(m[3].trim()) });
  }
  return byUrl;
}

const COOLDOWN_DAYS = 60;

/**
 * The scan-history status that keeps a pruned posting out, or null for an
 * expired one: data/expired-jobs.md already pins a confirmed death for good.
 * Location and age prunes get the same finite cooldown: location_filter is
 * config, and a row pruned under it must come back once the filter is widened
 * (lib/scan-history-columns.mjs keeps config verdicts unpinned for that reason).
 */
export function cooldownStatus(kind, today) {
  if (kind === 'expired') return null;
  return `cooldown:${new Date(Date.parse(`${today}T00:00:00Z`) + COOLDOWN_DAYS * 86_400_000).toISOString().slice(0, 10)}`;
}

/** Append the cooldown rows for the entries a run moved. */
export async function recordCooldowns(text, moved, today, historyPath) {
  const byUrl = pendingCells(text);
  const byStatus = new Map();
  for (const m of moved) {
    const status = cooldownStatus(m.kind, today);
    if (!status) continue;
    const row = byUrl.get(m.url) ?? {};
    if (!byStatus.has(status)) byStatus.set(status, []);
    byStatus.get(status).push({ url: m.url, company: row.company, title: row.role, source: 'prune-pipeline' });
  }
  for (const [status, offers] of byStatus) await appendToScanHistory(offers, today, status, { historyPath });
}

/** Pruned-log lines for the entries a run moved; company and role from their Pending line. */
export function prunedLogLines(text, moved, at) {
  const byUrl = pendingCells(text);
  const cell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
  return moved.map((m) => {
    const row = byUrl.get(m.url) ?? {};
    return [at, m.kind, m.url, row.company, row.role, m.reason].map(cell).join('\t');
  });
}

const PENDING_RE = /^##\s+(Pendientes|Pending)\s*$/i;
const PROCESSED_RE = /^##\s+(Procesadas|Processed)\s*$/i;
const PENDING_ITEM_RE = /^-\s\[ \]\s+(https?:\/\/\S+)(.*)$/;

/** Days between two YYYY-MM-DD dates, or null if the posted date is unusable. */
function ageInDays(postedIso, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(postedIso || '')) return null;
  const ms = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${postedIso}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : null;
}

/**
 * Decide what to prune and render the new pipeline text. Pure — no I/O — so the
 * decision can be tested and previewed (--dry-run prints the plan without ever
 * touching the file).
 *
 * @param {string} text - current pipeline.md
 * @param {Map<string, any>} dead - rows from parseExpiredLog, keyed by URL
 * @param {{staleDays?: number|null, today: string, keep?: Set<string>, policy?: (url: string, rest: string) => {kind: string, reason: string}|null}} opts
 *   keep: normalized URLs that only `expired` may move (the shortlist).
 *   policy: the location/aged check; returns why a row goes, or null.
 * @returns {{text: string, moved: Array<{url: string, reason: string, kind: string}>, pending: number}}
 */
export function planPrune(text, dead, { staleDays = null, today, keep = new Set(), policy = null }) {
  const deadByNormalized = new Map();
  for (const [url, row] of dead) deadByNormalized.set(normalizeUrlForDedup(url), row);

  const lines = text.split('\n');
  const pendStart = lines.findIndex((l) => PENDING_RE.test(l.trim()));
  if (pendStart === -1) return { text, moved: [], pending: 0 };

  // Every unchecked entry below the Pending header counts, not just the ones in
  // that first section: scan runs append their own `## Targeted-company run —
  // <date>` sections of `- [ ]` lines, and those are pending work too. Only a
  // Processed section is skipped — its entries are already resolved.
  const kept = [];
  const movedLines = [];
  const moved = [];
  let pending = 0;
  let inProcessed = false;
  let procIdx = -1;

  for (let i = pendStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s/.test(line)) {
      inProcessed = PROCESSED_RE.test(line.trim());
      if (inProcessed && procIdx === -1) procIdx = kept.length;
      kept.push(line);
      continue;
    }
    const m = inProcessed ? null : line.match(PENDING_ITEM_RE);
    if (!m) { kept.push(line); continue; }
    pending++;
    const [, url, rest] = m;
    const row = deadByNormalized.get(normalizeUrlForDedup(url));
    if (row) {
      const evidence = row.evidence ? `, ${row.evidence}` : '';
      const reason = `expired (confirmed ${row.removed}${evidence})`;
      movedLines.push(`- [x] ${url}${rest} — ${reason}`);
      moved.push({ url, reason, kind: 'expired' });
      continue;
    }
    if (keep.has(normalizeUrlForDedup(url))) { kept.push(line); continue; }
    if (staleDays) {
      const posted = (rest.match(/posted:\s*(\d{4}-\d{2}-\d{2})/) || [])[1];
      const age = ageInDays(posted, today);
      if (age !== null && age > staleDays) {
        const reason = `stale (posted ${posted}, ${age} days old > ${staleDays})`;
        movedLines.push(`- [x] ${url}${rest} — ${reason}`);
        moved.push({ url, reason, kind: 'stale' });
        continue;
      }
    }
    const drop = policy?.(url, rest);
    if (drop) {
      movedLines.push(`- [x] ${url}${rest} — ${drop.reason}`);
      moved.push({ url, ...drop });
      continue;
    }
    kept.push(line);
  }

  if (moved.length === 0) return { text, moved: [], pending };

  const head = lines.slice(0, pendStart + 1);
  if (procIdx === -1) {
    // No Processed section yet — create one, matching the language of the
    // Pending header we found so a Spanish file stays Spanish.
    const header = /Pending/i.test(lines[pendStart]) ? '## Processed' : '## Procesadas';
    return {
      text: [...head, ...kept, '', header, '', ...movedLines].join('\n'),
      moved,
      pending: pending - moved.length,
    };
  }
  const body = [...kept.slice(0, procIdx + 1), ...movedLines, ...kept.slice(procIdx + 1)];
  return { text: [...head, ...body].join('\n'), moved, pending: pending - moved.length };
}

/**
 * The inbox's fit score (0-5) for a pending row, from the text after its URL, or
 * null when nothing scores. Read and ranked by the inbox's own parser and scorer
 * so the two views of a row cannot drift.
 */
export function rowFit(rest, targets) {
  if (!targets) return null;
  // parseInbox wants a whole line; the URL itself does not affect fit.
  const [row] = parseInbox(`- [ ] https://row.invalid${rest}`);
  return scorePosting({ title: row.role, location: row.location, pay: row.compensation, rankStamp: row.rankStamp }, targets)?.score ?? null;
}

// Premier only. The Strong floor would have kept nearly half the pending list
// from ever aging out.
const isShielded = (rest, targets) => fitBand(rowFit(rest, targets)) === 'premier';

/**
 * Fit targets from the profile the inbox ranks against. A missing profile is an
 * empty one, as web/src/lib/inbox-fit-profile.mjs reads it: rows a previous pass
 * stamped still rank, so they keep their shield. One that will not load means no
 * shield, and rows age out as they did before the shield existed.
 */
export function readFitTargets(path) {
  try {
    return fitTargetsFromProfile(existsSync(path) ? loadYaml(readFileSync(path, 'utf-8')) : null);
  } catch (err) {
    console.error(`strong-match shield off: ${path} did not load (${err?.message || err})`);
    return null;
  }
}

/** Normalized URLs of pending rows strong enough that the age-out spares them. */
export function shieldedUrls(text, targets) {
  const out = new Set();
  if (!targets) return out;
  let inProcessed = false;
  for (const line of String(text).split('\n')) {
    if (/^##\s/.test(line)) { inProcessed = PROCESSED_RE.test(line.trim()); continue; }
    const m = inProcessed ? null : line.match(PENDING_ITEM_RE);
    if (m && isShielded(m[2], targets)) out.add(normalizeUrlForDedup(m[1]));
  }
  return out;
}

/**
 * The --location / --max-age check. `rest` is the row after the URL:
 * ` | company | title | location | …`. The location filter is called the way
 * scan.mjs calls it, so a row with no location falls back to the URL's hint.
 * `describe` gives the description already read for a URL, or ''.
 */
export function buildPolicy({ locationFilter = null, describe = () => '', firstSeen = new Map(), maxAgeDays = null, today, targets = null }) {
  return (url, rest) => {
    const cells = rest.split('|').map((c) => c.trim());
    const [, , title = '', location = ''] = cells;
    // A row with no location goes straight to its labeled segments.
    const loc = /^(?:posted|trust|yrs|note|rank):/.test(location) ? '' : location;
    if (locationFilter && !locationFilter(loc, url, title, { roleText: describe(url) })) {
      return { kind: 'location', reason: `outside location policy (${loc || 'no location'})` };
    }
    // A Premier match stays until it is skipped or scored; the age-out is for
    // the long tail the owner never got to.
    if (maxAgeDays && !isShielded(rest, targets)) {
      const found = firstSeen.get(normalizeUrlForDedup(url));
      const age = ageInDays(found, today);
      if (age !== null && age > maxAgeDays) {
        return { kind: 'aged', reason: `aged out (found ${found}, ${age} days > ${maxAgeDays})` };
      }
    }
    return null;
  };
}

/**
 * url -> the day the pipeline first took the posting in.
 *
 * Rows the scanner only observed (skipped_title, skipped_age, ...) are left out
 * when the URL has any other row: a URL first skipped under another title and
 * later re-listed as a new role must age from when it was added, not from the
 * old sighting. A URL with only observational rows falls back to the earliest.
 * Pure; fed one scan-history line at a time.
 */
export function firstSeenIndex() {
  const added = new Map();
  const observed = new Map();
  const earlier = (map, key, day) => { const prev = map.get(key); if (!prev || day < prev) map.set(key, day); };
  return {
    add(line) {
      const url = scanHistoryCell(line, 'url').trim();
      const day = scanHistoryCell(line, 'first_seen').trim().slice(0, 10);
      if (!url || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
      const status = (scanHistoryCell(line, 'status') || 'added').trim();
      // Only an `added` row is the pipeline taking the posting in. A dead
      // sighting (skipped_expired) before a re-listing dates nothing either.
      earlier(status === 'added' ? added : observed, normalizeUrlForDedup(url), day);
    },
    result() {
      const map = new Map(observed);
      for (const [key, day] of added) map.set(key, day);
      return map;
    },
  };
}

export function readFirstSeen(path) {
  const index = firstSeenIndex();
  if (existsSync(path)) forEachScanHistoryLine(path, (line) => index.add(line));
  return index.result();
}

/**
 * The shortlisted URLs, which no age, stale or location prune may move. A
 * missing file is an empty shortlist; a file that exists but will not parse
 * returns null, so the caller skips those prunes rather than exposing every
 * protected posting.
 */
export function parseShortlist(text) {
  if (text == null) return new Set();
  try {
    const list = JSON.parse(text).shortlist;
    return new Set((Array.isArray(list) ? list : []).map((i) => i?.url).filter(Boolean).map(normalizeUrlForDedup));
  } catch {
    return null;
  }
}

function readShortlist(path) {
  return parseShortlist(existsSync(path) ? readFileSync(path, 'utf-8') : null);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log('Usage: node prune-pipeline.mjs [--dry-run] [--stale <days>] [--location] [--max-age <days>]');
    console.log('  Moves confirmed-expired (and optionally stale, off-policy or aged) pending entries to "Processed".');
    process.exit(0);
  }
  const dryRun = args.includes('--dry-run');
  const staleIdx = args.indexOf('--stale');
  const staleDays = staleIdx >= 0 ? Number(args[staleIdx + 1]) : null;
  if (staleIdx >= 0 && (!Number.isFinite(staleDays) || staleDays <= 0)) {
    console.error(`--stale expects a positive number of days, got "${args[staleIdx + 1] ?? '(no value)'}"`);
    process.exit(1);
  }

  const ageIdx = args.indexOf('--max-age');
  const maxAgeDays = ageIdx >= 0 ? Number(args[ageIdx + 1]) : null;
  if (ageIdx >= 0 && (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0)) {
    console.error(`--max-age expects a positive number of days, got "${args[ageIdx + 1] ?? '(no value)'}"`);
    process.exit(1);
  }
  let locationFilter = null, describe;
  if (args.includes('--location')) {
    const filter = existsSync('portals.yml') ? loadYaml(readFileSync('portals.yml', 'utf-8'))?.location_filter : null;
    // No filter configured means nothing is off-policy; buildLocationFilter would pass everything anyway.
    if (filter) locationFilter = buildLocationFilter(filter);
    // A LinkedIn row names a city; only its description says the job is remote.
    if (filter?.workplace_policy?.remote === 'deny') describe = cachedJd;
  }

  if (!existsSync(PIPELINE_PATH)) {
    console.error(`No pipeline at ${PIPELINE_PATH}`);
    process.exit(1);
  }
  const dead = existsSync(EXPIRED_LOG_PATH) ? parseExpiredLog(readFileSync(EXPIRED_LOG_PATH, 'utf-8')) : new Map();
  // scan.mjs writes first_seen as the local day; a UTC today aged every row a
  // day early in a US evening run (the 19:00 alert).
  const today = localToday();

  const run = () => {
    const text = readFileSync(PIPELINE_PATH, 'utf-8');
    const keep = readShortlist('data/ui-state.json');
    if (!keep) {
      console.error('FAILED: data/ui-state.json will not parse, so the shortlist is unknown. Only confirmed-expired entries are pruned this run.');
    }
    const policy = keep && (locationFilter || maxAgeDays)
      ? buildPolicy({ locationFilter, describe, firstSeen: maxAgeDays ? readFirstSeen('data/scan-history.tsv') : new Map(), maxAgeDays, today, targets: maxAgeDays ? readFitTargets(getProfilePath(process.cwd())) : null })
      : null;
    const plan = planPrune(text, dead, { staleDays: keep ? staleDays : null, today, keep: keep ?? new Set(), policy });
    if (!dryRun && plan.moved.length > 0) {
      writeFileAtomic(PIPELINE_PATH, plan.text);
      const log = 'data/pruned-log.tsv';
      // The rows have already moved; a locked or full log must not turn that
      // into a failed prune (the sweep stops on one).
      try {
        appendFileSync(log, (existsSync(log) ? '' : PRUNED_LOG_HEADER + '\n') + prunedLogLines(text, plan.moved, new Date().toISOString()).join('\n') + '\n');
      } catch (err) {
        console.error(`pruned-log not written (${err?.code || err?.message || err}); ${plan.moved.length} row(s) moved to Processed regardless`);
      }
    }
    return { plan, text };
  };
  const { plan, text: before } = dryRun ? run() : await withPipelineLock(PIPELINE_PATH, async () => run());
  if (!dryRun && plan.moved.length > 0) {
    // After the pipeline lock: scan-history has a lock of its own. Like the
    // pruned-log, a failure here must not fail a prune that already happened.
    try {
      await recordCooldowns(before, plan.moved, today, 'data/scan-history.tsv');
    } catch (err) {
      console.error(`cooldown rows not written (${err?.code || err?.message || err}); a later scan may add the pruned rows again`);
    }
  }

  const expiredCount = plan.moved.filter((m) => m.kind === 'expired').length;
  const staleCount = plan.moved.filter((m) => m.kind === 'stale').length;
  const locationCount = plan.moved.filter((m) => m.kind === 'location').length;
  const agedCount = plan.moved.filter((m) => m.kind === 'aged').length;
  if (!args.includes('--quiet')) {
    for (const m of plan.moved) console.log(`  ${m.kind === 'expired' ? '❌' : '🕸️'} ${m.url} — ${m.reason}`);
  }
  console.log(
    `\n${dryRun ? 'Would move' : 'Moved'} ${plan.moved.length} entr${plan.moved.length === 1 ? 'y' : 'ies'} ` +
    `(${expiredCount} expired, ${staleCount} stale, ${locationCount} location, ${agedCount} aged). Pending now: ${plan.pending}.`
  );
  if (dryRun && plan.moved.length > 0) console.log('Dry run — pipeline.md unchanged. Re-run without --dry-run to apply.');
}

// Import-safe: only run the CLI when invoked directly, so tests can import planPrune.
if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
