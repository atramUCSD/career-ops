#!/usr/bin/env node
/**
 * notify-email.mjs — mail a snapshot of what changed in the pipeline.
 *
 * WHAT IT SENDS
 * A diff, never a dump. Each run compares the current pending set against
 * data/alert-state.json and reports only what is new since the last alert,
 * plus anything that has since crossed into a top match band, plus the
 * postings that retired. An unchanged pipeline sends nothing.
 *
 * PAYLOADS
 *  1. An inline, statically-styled table in the message body. Deliberately not
 *     the artifact HTML: mail clients strip <script>, external stylesheets and
 *     CSS custom properties, so the interactive page cannot render in an inbox.
 *  2. The same body as plain text, for clients that show no HTML.
 *  3. With attach_artifact: true, output/pipeline-artifact.html attached whole,
 *     which opens fully interactive in a browser. Off by default.
 *
 * WHAT IT NEVER DOES
 * Applies to anything. This path reads the pipeline and writes one email.
 *
 * FAILURE POSTURE
 * State is written only after Gmail returns 2xx. A failed send leaves every
 * posting marked unseen, so the next run re-alerts rather than silently
 * dropping a day of postings on the floor.
 *
 *   node notify-email.mjs --seed        # mark the current pipeline known, send nothing
 *   node notify-email.mjs --dry-run     # compose only; writes output/alert-preview.eml
 *   node notify-email.mjs --test        # send now, even if nothing changed; state untouched
 *   node notify-email.mjs               # compose and send
 *   node notify-email.mjs --to a@b.com  # override the configured recipient
 *   node notify-email.mjs --root profiles/<name>  # alert for another user layer
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadYaml } from './lib/yaml-document.mjs';
import { buildModel } from './build-artifact.mjs';
import { BANDS } from './callback-score.mjs';
import { sendRaw } from './gmail-send.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags } from './lib/cli-flags.mjs';
import { writeFileAtomic } from './tracker-utils.mjs';
import { analyzeFromContent, loadFollowupsEnabled } from './followup-cadence.mjs';
import { getProfilePath, resolveTrackerPath } from './path-resolver.mjs';
import { localToday } from './lib/local-today.mjs';
import { canonicalize, extractSkills, JS_NOTICE } from './skill-extract.mjs';
import { knownSkillsText } from './upskill.mjs';
import { parseShortlist, readFirstSeen, readFitTargets, shieldedUrls } from './prune-pipeline.mjs';
import { normalizeUrlForDedup } from './scan.mjs';
import { tailnetHost } from './web/src/lib/tailnet-host.mjs';
import { isAggregatorUrl } from './url-key.mjs';

// The scheduled path (scripts/alert.cmd under Task Scheduler) runs with a
// minimal environment and sources nothing, so without this the three GMAIL_*
// variables never reach gmail-send.mjs and every unattended send fails on
// "missing credentials". Same idiom, and same optional-dependency posture, as
// scan.mjs.
try {
  const { config } = await import('dotenv');
  // quiet: the startup banner would otherwise land on stdout, which --dry-run
  // and the seed path keep clean.
  config({ quiet: true });
} catch {
  // dotenv is optional — fall back to whatever is already in process.env.
}

const ROOT = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = 'data/alert-state.json';
const ARTIFACT_PATH = 'output/pipeline-artifact.html';

export const DEFAULTS = {
  enabled: true,
  to: '',
  min_match: 42,
  max_rows: 15,
  quiet_if_empty: true,
  attach_artifact: false,
  // Base URLs of the local web dashboard and the Cloudflare phone board. Either
  // one set adds links into that app; the local one also adds the follow-ups
  // digest. Blank keeps the mail as it was, which is what a profile layer mailed
  // to someone without this machine's dashboard needs.
  dashboard_url: '',
  cloud_url: '',
  // Extra terms for the weekly skills digest, on top of the CV's Skills section
  // and the shared vocabulary (skill-extract.mjs), which is software-heavy and
  // so misses most of a designer's or a firmware engineer's words.
  skill_terms: [],
  // The inbox age-out (runner.mjs INBOX_MAX_AGE_DAYS, prune-pipeline --max-age)
  // and how many days ahead the digest warns about a match it will drop.
  inbox_max_age_days: 14,
  expiring_warn_days: 3,
};

export function loadConfig(root = ROOT) {
  const path = join(root, 'config/alerts.yml');
  if (!existsSync(path)) return { ...DEFAULTS };
  const parsed = loadYaml(readFileSync(path, 'utf-8')) || {};
  const cfg = { ...DEFAULTS, ...(parsed.alerts || parsed) };
  // min_reply_odds was the pre-rewrite name on a 0-100 additive scale. An
  // existing config keeps working rather than going quiet, but it is read as
  // the same threshold on the new scale, so a stale 58 alerts on less.
  if (cfg.min_reply_odds !== undefined && (parsed.alerts || parsed).min_match === undefined) {
    cfg.min_match = cfg.min_reply_odds;
  }
  // A bare `dashboard_url:` parses to null and a port-only value to a number;
  // both reach .replace() at compose time.
  for (const k of ['dashboard_url', 'cloud_url']) cfg[k] = cfg[k] == null ? '' : String(cfg[k]);
  return cfg;
}

export function loadState(root = ROOT) {
  const path = join(root, STATE_PATH);
  if (!existsSync(path)) return { seen: [], strong: [], expired: 0, lastRun: null, runs: [] };
  try {
    const s = JSON.parse(readFileSync(path, 'utf-8'));
    return { seen: s.seen || [], strong: s.strong || [], expired: s.expired || 0, lastRun: s.lastRun || null, runs: s.runs || [] };
  } catch {
    // A corrupt state file must not wedge the alert. Treat it as a first run:
    // one noisy email beats a silent scheduler.
    return { seen: [], strong: [], expired: 0, lastRun: null, runs: [] };
  }
}

export function saveState(state, root = ROOT) {
  const path = join(root, STATE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  // Atomic: a run killed mid-write leaves the corrupt file that loadState reads
  // as a first run, re-mailing every alert.
  writeFileAtomic(path, JSON.stringify(state, null, 2) + '\n');
}

/**
 * What changed. `fresh` is what has never been alerted; `upgraded` is a
 * previously-alerted posting that has since reached a top band — worth a line,
 * because that is the one transition the match model can make in a favourable
 * direction after a posting is already known. A posting reaches it when its
 * description is finally read, or when a gate that was blocking it clears.
 */
export const TOP_BANDS = ['premier', 'strong'];

export function diffRows(rows, state, { min_match = 0, min_reply_odds } = {}) {
  const floor = min_match || min_reply_odds || 0;
  const seen = new Set(state.seen);
  const strongSeen = new Set(state.strong);
  const top = r => TOP_BANDS.includes(r.cbBand);
  const fresh = rows.filter(r => !seen.has(r.u) && r.cb >= floor);
  const upgraded = rows.filter(r => seen.has(r.u) && top(r) && !strongSeen.has(r.u));
  // Every row considered is marked seen, including the ones below the
  // threshold. They are already on the page; re-offering them every morning
  // would train the reader to ignore the mail.
  const nextSeen = [...new Set([...state.seen, ...rows.map(r => r.u)])];
  const nextStrong = [...new Set([...state.strong, ...rows.filter(top).map(r => r.u)])];
  return { fresh, upgraded, nextSeen, nextStrong };
}

// Pending URLs of the last runs, keyed by run id (the lastRun ISO time each mail
// links as &run=). The dashboard diffs one against pipeline.md to tell the
// reader of an older mail how far the inbox has moved (web/src/lib/alert-run.mjs).
// 14 is a week of twice-daily runs, about 1 MB at 800 pending.
export const RUN_SNAPSHOTS = 14;

/** `href` with run=<id> added, so the dashboard knows which mail it came from. */
export const withRun = (href, run) => (run ? `${href}${href.includes('?') ? '&' : '?'}run=${encodeURIComponent(run)}` : href);

// + and # stay: "C++ Engineer" and "C# Engineer" are two roles.
const foldText = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9+#]+/g, ' ').trim();

/** Company and title, normalised; a row missing either keys on its own URL, so blanks never fold together. */
export function repostKey(r) {
  const c = foldText(r.c), t = foldText(r.t);
  return c && t ? `${c}|${t}` : r.u;
}

/**
 * One row per company and title. The employer's URL beats an aggregator's
 * (url-key.mjs isAggregatorUrl), then the higher match; `copies` counts the
 * listings folded in. Order is first appearance, so a sorted input stays sorted
 * by its first copy.
 */
export function foldReposts(rows) {
  const rank = r => (isAggregatorUrl(r.u) ? 1 : 0) * 1000 - r.cb;
  const by = new Map();
  for (const r of rows) {
    const k = repostKey(r);
    const cur = by.get(k);
    if (!cur) by.set(k, { ...r, copies: 0 });
    else by.set(k, { ...(rank(r) < rank(cur) ? r : cur), copies: cur.copies + 1 });
  }
  return [...by.values()];
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function subjectFor({ fresh, upgraded, retired, date }) {
  const parts = [];
  if (fresh.length) parts.push(`${fresh.length} new`);
  const strong = fresh.filter(r => TOP_BANDS.includes(r.cbBand)).length + upgraded.length;
  if (strong) parts.push(`${strong} strong`);
  if (retired) parts.push(`${retired} retired`);
  return `career-ops — ${parts.join(', ') || 'no change'} (${date})`;
}

// Keyed off the scorer's own band list, in its own order, so a band rename
// cannot leave the mail painting every score the same grey. The ramp is the
// artifact's --fresh / --recent / --aging / --none / --stale, inlined because
// mail clients drop custom properties.
const BAND_RAMP = ['#2c7a51', '#3f7f6d', '#9a7420', '#8b8b8b', '#a04f2a'];
export const BAND_COLOR = Object.fromEntries(BANDS.map((b, i) => [b.id, BAND_RAMP[i] || '#4a6068']));

/**
 * Inline-styled table. Every rule is on the element: mail clients drop <style>
 * blocks, custom properties and class selectors, so the page's stylesheet is
 * of no use here and the two views are intentionally different documents.
 */
// `moreHref` is where the "+ N more" line points. The dashboard has no route per
// mail section (new, leaving, this week, left), so every section passes the inbox.
const moreLine = (n, text, href, cell, span) => `<tr><td colspan="${span}" style="${cell};color:#5e7278;font-size:12.5px">${
  href ? `<a href="${esc(href)}" style="color:#0f6f6b;text-decoration:none">+ ${n} more ${text}</a>` : `+ ${n} more ${text}`}</td></tr>`;

function rowsTable(rows, max, focus = null, moreHref = '') {
  const shown = rows.slice(0, max);
  const cell = 'padding:8px 10px;border-bottom:1px solid #d6dedf;font-size:14px;vertical-align:top';
  const head = 'padding:7px 10px;border-bottom:1px solid #c2cdcf;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#4a6068;text-align:left';
  const body = shown.map(r => `<tr>
  <td style="${cell};font-weight:700;font-size:17px;color:${BAND_COLOR[r.cbBand] || '#4a6068'};white-space:nowrap">${r.cb}</td>
  <td style="${cell}"><a href="${esc(focus ? focus(r.u) : r.u)}" style="color:#0f6f6b;text-decoration:none;font-weight:600">${esc(r.c)}</a><br>
    <span style="color:#12242c">${esc(r.t)}</span>${r.copies ? ` <span style="color:#5e7278;font-size:12.5px">· ${r.copies + 1} listings</span>` : ''}${focus ? ` <a href="${esc(r.u)}" style="color:#5e7278;font-size:12.5px">posting</a>` : ''}</td>
  <td style="${cell};color:#5e7278;font-size:12.5px;white-space:nowrap">${esc(r.seg)}<br>${
    r.left !== undefined ? `<b style="color:#a04f2a">${r.left}d left</b>` : r.age === null ? 'no date' : r.age + 'd'}</td>
</tr>`).join('');
  const more = rows.length > shown.length ? moreLine(rows.length - shown.length, 'in your pipeline', moreHref, cell, 3) : '';
  return `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px">
<tr><th style="${head}">Match</th><th style="${head}">Company &amp; role</th><th style="${head}">${shown[0]?.left !== undefined ? 'Where / days left' : 'Where / age'}</th></tr>
${body}${more}</table>`;
}

/**
 * Matches the inbox age-out will drop within `warn` days: at or above
 * `min`, not shortlisted (the prune spares those), oldest first.
 * `firstSeen` is prune-pipeline's own index, so the warning and the prune
 * agree on each posting's age.
 */
export function expiringSoon(rows, firstSeen, today, { maxAge = 14, warn = 3, min = 0, keep = new Set() } = {}) {
  const day = Date.parse(today);
  const out = [];
  for (const r of rows) {
    if (!(r.cb >= min)) continue;
    const key = normalizeUrlForDedup(r.u);
    if (keep.has(key)) continue;
    const found = firstSeen.get(key);
    if (!found) continue;
    const age = Math.round((day - Date.parse(found)) / 86_400_000);
    const left = maxAge - age;
    if (left >= 0 && left < warn) out.push({ ...r, left });
  }
  return out.sort((a, b) => a.left - b.left || b.cb - a.cb);
}

/** Entries data/pruned-log.tsv recorded after `since` (an ISO timestamp; '' = all). */
export function prunedSince(text, since = '') {
  return String(text ?? '').split('\n').slice(1).filter(Boolean).map((line) => {
    const [at, kind, url, company, role, reason] = line.split('\t');
    return { at, kind, url, company, role, reason };
  }).filter((e) => e.url && (!since || e.at > since));
}

/**
 * How the pending set moved since `prev`, the last run's snapshot ({ pending:
 * url[] }), or null without one.
 */
export function moveSince(prev, rows) {
  if (!prev) return null;
  const then = new Set(prev.pending);
  const now = new Set(rows.map(r => r.u));
  return { before: then.size, in: [...now].filter(u => !then.has(u)).length, out: [...then].filter(u => !now.has(u)).length };
}

function prunedSection(pruned, max, h, moreHref = '', prev = null) {
  const counts = {};
  for (const e of pruned) counts[e.kind] = (counts[e.kind] || 0) + 1;
  // Not in the last alert's pending set, so never in any mail: why "out" in the
  // header can be smaller than this section.
  const was = prev ? new Set(prev.pending) : null;
  const transient = was ? pruned.filter(e => !was.has(e.url)).length : 0;
  const cell = 'padding:6px 10px;border-bottom:1px solid #d6dedf;font-size:14px;vertical-align:top';
  const rows = pruned.slice(0, max).map(e => `<tr>
  <td style="${cell}"><a href="${esc(e.url)}" style="color:#0f6f6b;text-decoration:none;font-weight:600">${esc(e.company || e.url)}</a><br><span style="color:#5e7278;font-size:12.5px">${esc(e.role || '')}</span></td>
  <td style="${cell};color:#5e7278;font-size:12.5px">${esc(e.reason || e.kind)}</td>
</tr>`).join('');
  const more = pruned.length > max ? moreLine(pruned.length - max, 'left the inbox', moreHref, cell, 2) : '';
  return h(`Left your inbox since the last alert — ${pruned.length}`)
    + `<p style="margin:0 0 6px;font-size:13px;color:#5e7278">${Object.entries(counts).map(([k, n]) => `${n} ${esc(k)}`).join(' · ')}${
      transient ? ` · ${transient} of them arrived after the last alert and left before this one` : ''}</p>`
    + `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px">${rows}${more}</table>`;
}

const UNREAD_LABEL = {
  rate_limit: 'rate-limited', rate_limited: 'rate-limited', network: 'network error', server: 'server error',
  auth: 'refused', slug_gone: 'board gone', unknown: 'error', unverified_zero: 'no answer',
};

/**
 * Boards the last scan did not read, or read only in part, from its rows in
 * data/portal-health.tsv (one row per board per run, all with the run's
 * timestamp). A posting on one of them may be missing from the mail, which the
 * mail used to leave unsaid.
 *
 * @param {string} tsv
 * @returns {{ failed: { company: string, why: string }[], partial: string[] }}
 */
export function unreadSources(tsv) {
  const rows = String(tsv || '').split(/\r?\n/).slice(1).filter(Boolean).map(line => line.split('\t'));
  const last = rows.reduce((max, r) => (r[0] > max ? r[0] : max), '');
  const failed = [];
  const partial = [];
  for (const [when, company, status] of rows) {
    if (when !== last || !company) continue;
    if (status === 'partial') partial.push(company);
    else if (UNREAD_LABEL[status]) failed.push({ company, why: UNREAD_LABEL[status] });
  }
  return { failed, partial };
}

function sourcesSection({ failed, partial }, h) {
  const parts = [
    failed.length ? `<b>Not read:</b> ${failed.map(f => `${esc(f.company)} (${f.why})`).join(', ')}.` : '',
    partial.length ? `<b>Partly read:</b> ${partial.map(esc).join(', ')}.` : '',
  ].filter(Boolean);
  return h(`Sources not fully read this run — ${failed.length + partial.length}`)
    + `<p style="margin:0;font-size:13.5px;line-height:1.6">${parts.join('<br>')}</p>`
    + `<p style="margin:6px 0 0;font-size:12.5px;color:#5e7278">Postings on these boards may be missing above. The next run tries them again.</p>`;
}

/**
 * The follow-ups the dashboard's Follow-ups page flags today: overdue, plus
 * "urgent" (the company replied and the answer is still owed).
 */
export function dueFollowups(root = ROOT) {
  const tracker = resolveTrackerPath(root);
  if (!existsSync(tracker)) return [];
  const read = p => (existsSync(p) ? readFileSync(p, 'utf-8') : '');
  // ponytail: the cadence thresholds are the owner's (followup-cadence binds its
  // profile at import), so a layer with its own follow_ups cadence is judged
  // by the owner's. Thread a cadence through analyzeFromContent if one diverges.
  const { entries = [] } = analyzeFromContent(read(tracker), read(join(root, 'data/follow-ups.md')), {
    enabled: loadFollowupsEnabled(getProfilePath(root)),
    statusLogContent: read(join(dirname(tracker), 'status-log.tsv')),
  });
  return entries.filter(e => e.urgency === 'urgent' || e.urgency === 'overdue');
}

const link = (href, text) => `<a href="${esc(href)}" style="color:#0f6f6b;font-weight:600;text-decoration:none">${text}</a>`;

/** Local Monday of the week containing `now`. Local, not UTC: the 19:00 Pacific run is already tomorrow in UTC. */
export function weekStartOf(now = new Date()) {
  const d = new Date(now);
  d.setDate(d.getDate() - (d.getDay() + 6) % 7);
  return localToday(d);
}

/**
 * This week's best pending postings: first seen on or after `since` and at or
 * above the alert floor, highest match first. Derived from scan-history's
 * first_seen on every run rather than stored, so it rolls over on Monday by
 * itself and drops a posting the moment it leaves the pending pipeline.
 */
export function weekTop(rows, firstSeen, since, min) {
  return rows
    .filter(r => r.cb >= min && (firstSeen.get(r.u)?.seen || '').slice(0, 10) >= since)
    .sort((a, b) => b.cb - a.cb);
}

/**
 * The CV's own word bank: the terms its Skills section lists, as written.
 * "Adobe Creative Suite (Photoshop, Illustrator)" yields all three; a
 * parenthetical longer than four words is a description, not a skill.
 */
export function cvSkillTerms(cv) {
  const lines = String(cv ?? '').split('\n');
  const start = lines.findIndex(l => /^#{1,3}\s.*skills/i.test(l));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && /^#{1,3}\s/.test(l));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).join('\n')
    .replace(/\*\*[^*]+:\*\*/g, ',').replace(/^\s*[-*]\s+/gm, ',').replace(/\n\s*\n/g, ',').replace(/\s+/g, ' ');
  const terms = [];
  let depth = 0, item = '';
  const take = s => {
    // "WCAG & Section 508 Compliance" is two skills; " and " is left alone,
    // since splitting "Survey Design and Analysis" would bank "Analysis".
    for (const p of s.replace(/\([^)]*\)/g, '').split('&')) if (p.trim()) terms.push(p.trim().replace(/\s+/g, ' '));
    for (const inner of s.match(/\(([^)]*)\)/g) || []) {
      for (const p of inner.slice(1, -1).split(/[,/]/)) if (p.trim() && p.trim().split(' ').length <= 4) terms.push(p.trim());
    }
  };
  for (const ch of section + ',') {
    if (ch === ',' && !depth) { take(item); item = ''; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    item += ch;
  }
  return [...new Set(terms.filter(s => /[a-z]/i.test(s) && s.split(' ').length <= 4))];
}

/**
 * A term as a matcher. One or two letters ("C", "R") match case-sensitively and
 * not inside "C-suite", "D.C." or "C++", or every posting would name them.
 */
export function termPattern(term) {
  const e = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return term.length <= 2
    ? new RegExp(`(?<![\\w+#.\\-/])${e}(?![\\w+#\\-/]|\\.\\w)`)
    : new RegExp(`(?<![\\w+#])${e}(?![\\w+#])`, 'i');
}

/**
 * Skills named in the descriptions of this week's postings, counted once per
 * posting, each marked by whether the recipient's CV or profile has it. The
 * word bank is the recipient's own (CV Skills section plus alerts.yml
 * skill_terms) over the shared vocabulary, so a profile layer gets its own.
 * Only descriptions enrich-jd.mjs has cached are read; gated rows (match 0) are
 * left out, since a clearance or seniority gate says nothing about skills.
 */
export function weekSkills({ rows, firstSeen, since, root = ROOT, cv = '', profile = '', extra = [], limit = 18 }) {
  const week = rows.filter(r => r.cb > 0 && (firstSeen.get(r.u)?.seen || '').slice(0, 10) >= since);
  const own = [...cvSkillTerms(cv), ...extra.map(String)].map(t => [t, termPattern(t)]);
  const key = t => canonicalize(t).toLowerCase();
  const known = new Set([...extractSkills(knownSkillsText(cv, profile))].map(key));
  for (const t of cvSkillTerms(cv)) known.add(key(t));
  const counts = new Map();
  let read = 0;
  for (const r of week) {
    const p = join(root, 'data/jd-cache', createHash('sha1').update(r.u).digest('hex') + '.txt');
    if (!existsSync(p)) continue;
    const text = readFileSync(p, 'utf-8').replace(JS_NOTICE, ' ');
    read++;
    const named = new Map([...extractSkills(text)].map(s => [key(s), s]));
    for (const [t, re] of own) if (!named.has(key(t)) && re.test(text)) named.set(key(t), t);
    for (const [k, name] of named) {
      const c = counts.get(k) || counts.set(k, { name, n: 0, have: known.has(k) }).get(k);
      c.n++;
    }
  }
  const top = [...counts.values()].filter(c => c.n >= 2)
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, limit);
  return { found: week.length, read, top };
}

function skillsSection({ found, read, top }, weekStart, h) {
  const chip = c => `<span style="display:inline-block;margin:0 6px 6px 0;padding:3px 9px;border-radius:11px;font-size:13px;${
    c.have ? 'background:#e3f1ef;color:#0f6f6b' : 'background:#fbefd9;color:#8a5a14'}">${esc(c.name)} <b>${c.n}</b></span>`;
  const gaps = top.filter(c => !c.have).slice(0, 3);
  return [
    h(`Skills in this week's postings`),
    `<p style="margin:0 0 8px;font-size:13px;color:#5e7278">From ${read} description${read === 1 ? '' : 's'} read of ${found} posting${found === 1 ? '' : 's'} found since ${esc(weekStart)}. The number is how many named the skill. <span style="color:#0f6f6b">Teal</span>: on your CV · <span style="color:#8a5a14">amber</span>: not on it.</p>`,
    `<p style="margin:0;line-height:1.5">${top.map(chip).join('')}</p>`,
    gaps.length
      ? `<p style="margin:6px 0 0;font-size:13.5px">Most asked for and not on your CV: ${gaps.map(c => `<b>${esc(c.name)}</b> (${c.n})`).join(', ')}.</p>`
      : `<p style="margin:6px 0 0;font-size:13.5px">Every skill above is already on your CV.</p>`,
  ].join('\n');
}

export function composeBody({ fresh, upgraded, model, cfg, date, due = [], week = [], weekStart = '', skills = null, expiring = [], pruned = [], tailnet = '', sources = null, run = '', prev = null }) {
  const wrap = s => `<div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;color:#12242c;background:#ffffff;padding:4px">${s}</div>`;
  const h = t => `<h2 style="font-size:15px;letter-spacing:.04em;text-transform:uppercase;color:#4a6068;margin:22px 0 8px">${t}</h2>`;
  // With Tailscale up, the dashboard answers on the phone too, through Serve on
  // the machine's tailnet name, so every link goes there and each posting opens
  // on its own with Shortlist, Skip and Score (/pipeline?focus=). The Cloudflare
  // board is then left out: it is a copy that only a sync keeps current.
  // Without Tailscale the mail keeps the loopback and Cloudflare links.
  const base = tailnet ? `https://${tailnet}` : cfg.dashboard_url ? cfg.dashboard_url.replace(/\/+$/, '') : '';
  const app = base ? path => withRun(base + path, run) : null;
  // The triage queue. INBOX is the default tab, but the explicit tab survives a
  // default change and is the form the app's own links use (pipeline-view.tsx).
  const inbox = app ? app('/pipeline?tab=INBOX') : '';
  const focus = tailnet ? url => app(`/pipeline?focus=${encodeURIComponent(url)}`) : null;
  // The phone board has no per-posting route, only its two hash views.
  const cloud = !tailnet && cfg.cloud_url ? cfg.cloud_url.replace(/[#/]+$/, '') : '';
  const out = [];
  // Against the last alert's own pending set, so last + in − out = pending
  // exactly. "In" is larger than "New" by the rows below min_match and the
  // rows seen in an earlier run; "out" is every way a row leaves, the
  // dashboard's scores and skips included.
  const flow = moveSince(prev, model.rows);
  out.push(`<p style="margin:0 0 4px;font-size:13px;color:#5e7278">career-ops · ${date} · ${model.rows.length} pending across ${new Set(model.rows.map(r => r.c)).size} companies${
    flow ? ` · ${flow.before} at the last alert, ${flow.in} in, ${flow.out} out` : ''}</p>`);
  if (fresh.length) {
    out.push(h(`New since the last alert — ${fresh.length}`));
    out.push(rowsTable([...fresh].sort((a, b) => b.cb - a.cb), cfg.max_rows, focus, inbox));
  }
  if (upgraded.length) {
    out.push(h(`Now a top match — ${upgraded.length}`));
    out.push(rowsTable([...upgraded].sort((a, b) => b.cb - a.cb), cfg.max_rows, focus, inbox));
  }
  if (!fresh.length && !upgraded.length) {
    out.push(`<p style="margin:16px 0">No new postings this run.</p>`);
  } else if (app || cloud) {
    // The desk link is loopback and dead on the phone the mail is often read on.
    const acts = [
      cloud && link(cloud + '/#postings', 'Shortlist on your phone'),
      inbox && link(inbox, cloud ? 'Score at your desk' : 'Score, shortlist or dismiss these in the inbox'),
    ].filter(Boolean);
    out.push(`<p style="margin:10px 0 0;font-size:13.5px">${acts.join(' · ')}</p>`);
  }
  if (expiring.length) {
    out.push(h(`Leaves your inbox within ${cfg.expiring_warn_days} days — ${expiring.length}`));
    out.push(`<p style="margin:0 0 6px;font-size:13px;color:#5e7278">Not shortlisted, so the ${cfg.inbox_max_age_days}-day age-out drops them. Days left counts from the day each was first found; 0 is its last day. Shortlist or score one to keep it.</p>`);
    out.push(rowsTable(expiring, cfg.max_rows, focus, inbox));
    if (inbox) out.push(`<p style="margin:10px 0 0;font-size:13.5px">${link(inbox, 'Shortlist or score them in the inbox')}</p>`);
  }
  if (pruned.length) out.push(prunedSection(pruned, cfg.max_rows, h, inbox, prev));
  // After the run's own news, so a quiet run says so before repeating the week.
  if (week.length) {
    out.push(h(`Best of this week (since ${esc(weekStart)}) — ${week.length}`));
    out.push(rowsTable(week, cfg.max_rows, focus, inbox));
  }
  if (skills?.top.length) out.push(skillsSection(skills, weekStart, h));
  if (due.length) {
    const cell = 'padding:6px 10px;border-bottom:1px solid #d6dedf;font-size:14px;vertical-align:top';
    out.push(h(`Follow-ups due — ${due.length}`));
    out.push(`<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;max-width:640px">${due.slice(0, 5).map(e => `<tr>
  <td style="${cell}"><b>${esc(e.company)}</b><br><span style="color:#5e7278;font-size:12.5px">${esc(e.role)}</span></td>
  <td style="${cell};white-space:nowrap;color:${e.urgency === 'urgent' ? '#a04f2a' : '#9a7420'}">${e.urgency === 'urgent' ? 'they replied' : 'overdue'} · ${e.daysSinceApplication}d</td>
</tr>`).join('')}${due.length > 5 ? moreLine(due.length - 5, 'due', app ? app('/followups') : '', cell, 2) : ''}</table>`);
    if (app) out.push(`<p style="margin:8px 0 0;font-size:13.5px">${link(app('/followups'), 'Draft and log them in Follow-ups')}</p>`);
  }
  if (sources && sources.failed.length + sources.partial.length) out.push(sourcesSection(sources, h));
  out.push(h('Snapshot'));
  out.push(`<p style="margin:0;font-size:14px;line-height:1.6">
    ${BANDS.map(b => `${model.rows.filter(r => r.cbBand === b.id).length} ${b.id}`).join(' · ')} ·
    ${model.expired.count} expired to date${app ? ` · ${link(app('/pipeline'), 'open Pipeline')}` : ''}</p>`);
  // Labels match the app's nav (web/src/lib/nav-items.ts).
  const desk = app ? [['/', 'Home'], ['/pipeline', 'Pipeline'], ['/board', 'Board'], ['/followups', 'Follow-ups'],
    ['/cv', 'CV'], ['/analytics', 'Analytics'], ['/setup', 'Setup'], ['/config', 'Config']].map(([p, t]) => link(app(p), t)) : [];
  const phone = cloud ? [link(cloud + '/', 'Board'), link(cloud + '/#postings', 'Shortlist or run a scan')] : [];
  if (desk.length || phone.length) {
    out.push(h('Open the full app'));
    out.push(`<p style="margin:0;font-size:14px;line-height:1.9">${[
      desk.length ? `<span style="color:#5e7278">${tailnet ? 'Desk or phone' : 'At the desk'}</span>&nbsp; ${desk.join(' · ')}` : '',
      phone.length ? `<span style="color:#5e7278">On the phone</span>&nbsp; ${phone.join(' · ')}` : '',
    ].filter(Boolean).join('<br>')}</p>`);
  }
  out.push(`<p style="margin:20px 0 0;font-size:12px;color:#5e7278;line-height:1.6">
    Match is 100 × eligibility × fit × timing, read from the posting's own description — a prior on
    what is worth reading, not a fit score and not a verdict. A 0 means a hard gate fired (clearance,
    years, degree, comp floor) and the pipeline page names which. Approved Greenhouse packets on Review
    are submitted from your PC; everything else you submit by hand.</p>`);
  return wrap(out.join('\n'));
}

const b64 = s => Buffer.from(s, 'utf-8').toString('base64').replace(/(.{76})/g, '$1\r\n');

/**
 * The text/plain alternative, derived from the HTML body so the two cannot drift.
 * ponytail: handles only the markup composeBody and apply-runner/chain.mjs write,
 * where scraped text is already escaped; use a real converter for anything else.
 */
export function htmlToText(html) {
  return html
    .replace(/\s+/g, ' ')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g, (_, href, label) => (label === href ? href : `${label} (${href})`))
    .replace(/<tr>(.*?)<\/tr>/g, (_, row) => row.split(/<\/t[dh]>/).map(c => c.replace(/<br>/g, ' · ').trim()).filter(Boolean).join(' | ') + '\n')
    .replace(/<\/span><span/g, '</span> · <span')
    .replace(/<li>/g, '- ')
    .replace(/<br>|<\/li>/g, '\n')
    .replace(/<\/(?:p|h2|table|ul)>/g, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .split('\n').map(l => l.replace(/ +/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim() + '\n';
}

/** RFC 5322 message: the body as plain text and HTML, optional artifact attachment. */
export function encodeMime({ to, subject, html, attachment }) {
  const stem = 'careerops-' + subject.replace(/\W+/g, '').slice(0, 12);
  const part = (type, content, ...extra) => [`Content-Type: ${type}`, ...extra, 'Content-Transfer-Encoding: base64', '', b64(content)].join('\r\n');
  const multipart = (kind, boundary, parts) => [
    `Content-Type: multipart/${kind}; boundary="${boundary}"`,
    '',
    ...parts.flatMap(p => [`--${boundary}`, p]),
    `--${boundary}--`,
    '',
  ].join('\r\n');
  // Plain text first: a client shows the last alternative it can render.
  const body = multipart('alternative', `${stem}-a`, [
    part('text/plain; charset="UTF-8"', htmlToText(html)),
    part('text/html; charset="UTF-8"', html),
  ]);
  return [
    `To: ${to}`,
    // RFC 2047 only when needed. The subject carries an em dash, so in
    // practice this branch is taken — the ASCII path exists so a subject that
    // does not need encoding stays readable in the .eml preview.
    `Subject: ${/^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`}`,
    'MIME-Version: 1.0',
    attachment
      ? multipart('mixed', `${stem}-b`, [
        body,
        part(`text/html; charset="UTF-8"; name="${attachment.name}"`, attachment.content, `Content-Disposition: attachment; filename="${attachment.name}"`),
      ])
      : body,
  ].join('\r\n');
}

export const toBase64Url = mime =>
  Buffer.from(mime, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Compose the run. Pure enough to test: it reads the repo but sends nothing
 * and writes nothing. `send` is a separate step on purpose.
 */
export function composeRun({ root = ROOT, now = new Date(), cfg = null, model = null, test = false, tailnet = null } = {}) {
  const config = cfg || loadConfig(root);
  const m = model || buildModel({ root, now });
  const state = loadState(root);
  // Local, not UTC: the 19:00 run is already tomorrow in UTC west of Greenwich.
  const date = localToday(now);
  const diff = diffRows(m.rows, state, config);
  const { nextSeen, nextStrong } = diff;
  // A repost of a role a mail already carried (same company and title, another
  // URL, usually an aggregator's) is not news; it is still marked seen. Only a
  // row at or above the floor was carried: a weak copy seen earlier must not
  // hide a strong posting of the same role.
  const seenBefore = new Set(state.seen);
  const floor = config.min_match || config.min_reply_odds || 0;
  const known = new Set(m.rows.filter(r => seenBefore.has(r.u) && r.cb >= floor).map(repostKey));
  const fresh = foldReposts(diff.fresh.filter(r => !known.has(repostKey(r))));
  const upgraded = foldReposts(diff.upgraded);
  // Newly confirmed-expired postings. Only this wakes a quiet run; the subject's
  // "retired" is the Left-your-inbox count below, every reason included.
  const expiredNow = Math.max(0, m.expired.count - state.expired);
  // A test proves the pipe works, so it sends even when nothing changed.
  const quiet = !test && config.quiet_if_empty && !fresh.length && !upgraded.length && !expiredNow;

  const artifactPath = join(root, ARTIFACT_PATH);
  const attachment = config.attach_artifact && existsSync(artifactPath)
    ? { name: 'pipeline-artifact.html', content: readFileSync(artifactPath, 'utf-8') }
    : null;

  // The digest is optional; a tracker it cannot read must not cost the alert.
  let due = [];
  if (config.dashboard_url) {
    try { due = dueFollowups(root); } catch (e) { console.error(`followups digest FAILED - ${e.message}`); }
  }
  // The weekly table never un-quiets a run: it repeats what earlier runs already sent.
  const weekStart = weekStartOf(now);
  const week = foldReposts(weekTop(m.rows, m.firstSeen || new Map(), weekStart, config.min_match));
  // Like the digest, optional: unreadable files must not cost the alert.
  let skills = null;
  try {
    skills = weekSkills({
      rows: m.rows, firstSeen: m.firstSeen || new Map(), since: weekStart, root,
      cv: existsSync(join(root, 'cv.md')) ? readFileSync(join(root, 'cv.md'), 'utf-8') : '',
      profile: existsSync(getProfilePath(root)) ? readFileSync(getProfilePath(root), 'utf-8') : '',
      extra: Array.isArray(config.skill_terms) ? config.skill_terms : [],
    });
  } catch (e) { console.error(`skills digest FAILED - ${e.message}`); }
  // Like the digest, optional: what the inbox age-out will drop next, and what
  // the prunes dropped since the last alert. Neither un-quiets a run.
  let expiring = [];
  let pruned = [];
  try {
    const ui = join(root, 'data/ui-state.json');
    const keep = parseShortlist(existsSync(ui) ? readFileSync(ui, 'utf-8') : null);
    // A shortlist that will not parse makes prune move nothing but expired rows,
    // so nothing is about to age out either.
    if (keep) {
      // Premier rows never age out (prune-pipeline's shield), so they are not about to leave.
      const pipe = join(root, 'data/pipeline.md');
      if (existsSync(pipe)) for (const url of shieldedUrls(readFileSync(pipe, 'utf-8'), readFitTargets(getProfilePath(root)))) keep.add(url);
      expiring = foldReposts(expiringSoon(m.rows, readFirstSeen(join(root, 'data/scan-history.tsv')), date, {
        maxAge: config.inbox_max_age_days, warn: config.expiring_warn_days, min: config.min_match, keep,
      })).sort((a, b) => a.left - b.left || b.cb - a.cb); // the fold keeps first-copy order; re-sort on its pick
    }
    const log = join(root, 'data/pruned-log.tsv');
    if (existsSync(log)) pruned = prunedSince(readFileSync(log, 'utf-8'), state.lastRun || '');
  } catch (e) { console.error(`inbox age-out digest FAILED - ${e.message}`); }
  // Like the digest, optional: a health file it cannot read must not cost the alert.
  let sources = null;
  try {
    const health = join(root, 'data/portal-health.tsv');
    if (existsSync(health)) sources = unreadSources(readFileSync(health, 'utf-8'));
  } catch (e) { console.error(`source health FAILED - ${e.message}`); }
  const retired = pruned.length;
  const subject = (test ? '[test] ' : '') + subjectFor({ fresh, upgraded, retired, date });
  // Only a mail that already links into the dashboard moves to its tailnet name.
  const tail = config.dashboard_url ? (tailnet ?? tailnetHost()) : '';
  // The run id is the lastRun this send records, so a link names its own mail.
  const run = now.toISOString();
  const html = composeBody({ fresh, upgraded, model: m, cfg: config, date, due, week, weekStart, skills, expiring, pruned, tailnet: tail, sources, run, prev: state.runs.at(-1) || null });
  return {
    quiet,
    subject,
    html,
    to: config.to,
    counts: { fresh: fresh.length, upgraded: upgraded.length, retired, pending: m.rows.length },
    mime: quiet ? '' : encodeMime({ to: config.to, subject, html, attachment }),
    nextState: {
      seen: nextSeen, strong: nextStrong, expired: m.expired.count, lastRun: run,
      runs: [...state.runs, { id: run, pending: m.rows.map(r => r.u) }].slice(-RUN_SNAPSHOTS),
    },
  };
}

/**
 * The short mail for a run that stopped before its alert. Silence otherwise
 * reads the same as "nothing new" (quiet_if_empty).
 *
 * @param {{ what: string, when: Date }} run
 */
export function composeFailure({ what, when }) {
  const date = localToday(when);
  const time = when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const html = `<div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;color:#12242c;font-size:14px;line-height:1.6">
<p style="margin:0 0 8px">The career-ops run at ${esc(time)} on ${esc(date)} stopped: ${esc(what)}.</p>
<p style="margin:0;color:#5e7278">Nothing was marked seen, so the next alert includes everything this one would have sent. The stage rows are in data/alert-log.tsv.</p></div>`;
  return { subject: `career-ops: the ${date} run stopped`, html };
}

// A mistyped flag here is not harmless: `--dryrun` used to fall through to a
// real send that also advanced the alert state.
const KNOWN_FLAGS = ['--dry-run', '--test', '--seed', '--to', '--root', '--failure', '--help', '-h'];
const VALUE_FLAGS = ['--to', '--root', '--failure'];

const USAGE = `Usage:
  node notify-email.mjs --seed        # mark the current pipeline known, send nothing
  node notify-email.mjs --dry-run     # compose only; writes output/alert-preview.eml
  node notify-email.mjs --test        # send now, even if nothing changed; state untouched
  node notify-email.mjs               # compose and send
  node notify-email.mjs --to a@b.com  # override the configured recipient
  node notify-email.mjs --root profiles/<name>  # alert for another user layer
  node notify-email.mjs --failure "<what>"  # mail that a run stopped (runner.mjs); --dry-run composes only
  node notify-email.mjs --help|-h     # print this usage block and exit`;

async function main(argv) {
  validateFlags(argv, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  const dry = hasFlag(argv, '--dry-run');
  const test = hasFlag(argv, '--test');
  const seed = hasFlag(argv, '--seed');
  const to = flagValue(argv, '--to');
  // Same flag as build-artifact.mjs: config, state, pipeline and attachment all
  // move to that user layer, so a profile gets its own recipient and its own diff.
  const rootArg = flagValue(argv, '--root');
  const root = rootArg ? resolve(rootArg) : ROOT;
  const cfg = loadConfig(root);
  if (to) cfg.to = to;
  // Off silences the scheduled run only. A test, a dry run or a seed is a
  // person asking for that one thing now.
  if (cfg.enabled === false && !test && !dry && !seed) {
    console.log('  alerts off in config/alerts.yml — nothing sent');
    return;
  }

  const failure = flagValue(argv, '--failure');
  if (failure) {
    const { subject, html } = composeFailure({ what: failure, when: new Date() });
    const mime = encodeMime({ to: cfg.to, subject, html });
    if (dry) {
      const out = join(root, 'output', 'alert-failure-preview.eml');
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, mime);
      console.log(`  dry run — ${resolve(out)}, nothing sent`);
      return;
    }
    if (!cfg.to) throw new Error('no recipient: set alerts.to in config/alerts.yml');
    const id = await sendRaw(toBase64Url(mime));
    console.log(`  failure notice sent to ${cfg.to}${id ? ` (${id})` : ''}`);
    return;
  }

  const run = composeRun({ root, cfg, test });
  const { fresh, upgraded, retired } = run.counts;

  // First run against an established pipeline is not an alert, it is a
  // backlog: 221 postings the reader already knows about. Seeding marks the
  // current state as known so the first scheduled mail is a real diff.
  if (seed) {
    saveState(run.nextState, root);
    console.log(`  seeded — ${run.nextState.seen.length} postings marked known, nothing sent`);
    return;
  }
  console.log(`${run.subject}\n  new ${fresh} · upgraded ${upgraded} · retired ${retired} · pending ${run.counts.pending}`);

  if (run.quiet) {
    console.log('  nothing changed — quiet_if_empty is on, no mail sent');
    return;
  }
  if (dry) {
    const out = join(root, 'output', 'alert-preview.eml');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, run.mime);
    console.log(`  dry run — ${resolve(out)} (${Math.round(run.mime.length / 1024)}KB), nothing sent, state untouched`);
    return;
  }
  if (!run.to) {
    console.error('  no recipient: set alerts.to in config/alerts.yml or pass --to');
    process.exitCode = 1;
    return;
  }
  const id = await sendRaw(toBase64Url(run.mime));
  // A test leaves state alone, so the next scheduled digest still reports
  // everything the test showed.
  if (test) {
    console.log(`  test sent to ${run.to}${id ? ` (${id})` : ''}, state untouched`);
    return;
  }
  // Only now. A send that threw leaves every posting unseen for the next run.
  saveState(run.nextState, root);
  console.log(`  sent to ${run.to}${id ? ` (${id})` : ''}`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch(e => { console.error(`  ${e.message}`); process.exitCode = 1; });
}
