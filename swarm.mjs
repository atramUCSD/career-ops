#!/usr/bin/env node
/**
 * swarm.mjs — the conductor: discovery → liveness → prune → lane classification
 * → (later phases) pre-screen → evaluation → staged application package.
 *
 * WHY THIS EXISTS
 * `scan.mjs` fills `data/pipeline.md`. `batch/batch-runner.sh` evaluates offers
 * listed in `batch/batch-input.tsv`. Nothing ever built the second file from the
 * first, so a 400-entry pending list only ever converted into applications by a
 * human running four scripts in the right order and hand-writing the TSV.
 *
 * WHAT THIS IS NOT
 * It is not a replacement for `batch/batch-runner.sh`. That script already owns
 * worker dispatch, the PID pool, the state lock, report-number reservation,
 * retry and rate-limit pause, and post-run reconciliation. This conductor owns
 * only the stages that never existed, and shells out to the runner for
 * evaluation (phase 2).
 *
 * THE PLAYWRIGHT BOUNDARY
 * The conductor is the only process in a swarm run that may touch a browser.
 * Stage 2 uses `check-liveness.mjs --api-only`, which never opens one; any JD
 * that needs rendering is fetched serially here (phase 2) and handed to workers
 * as a file. Workers stay browserless and therefore parallel-safe — the rule in
 * `modes/_shared.md` ("never 2+ agents with Playwright in parallel") is
 * satisfied by construction, not by convention.
 *
 * Nothing here submits an application, ever. The pipeline stops at a package
 * staged for human review.
 *
 * Run: node swarm.mjs [--dry-run] [--scan [--since N]] [--stale N] [--max-age N] [--liveness-skip hosts] [--max-evals N]
 */

import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'fs';
import { spawn, spawnSync } from 'child_process';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { flagValue, hasFlag } from './lib/cli-flags.mjs';
import { loadLanes, laneForTitle, checkLaneRegistration } from './lanes.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

import { getCareerOpsRoot } from './path-resolver.mjs';
import { unescapeMarkdownField } from './scan.mjs';
const ROOT = dirname(fileURLToPath(import.meta.url));
const PIPELINE_PATH = process.env.CAREER_OPS_PIPELINE || join(getCareerOpsRoot(), 'data', 'pipeline.md');

const PENDING_ITEM_RE = /^-\s\[ \]\s+(https?:\/\/\S+)(.*)$/;
const PROCESSED_RE = /^##\s+(Procesadas|Processed)\s*$/i;
const LABELED_RE = /^(posted|trust|yrs|note|rank):\s*(.*)$/i;

/**
 * Parse the pending entries out of a pipeline.md.
 *
 * Rows are variable-width (`modes/pipeline.md` → "Format of pipeline.md"): a
 * bare URL, or url + company + title + optional location + optional
 * compensation, with optional labeled `posted:` / `trust:` / `note:` segments
 * riding on any shape. Positional cells are read in order, labeled ones by name,
 * so a row carrying only `posted:` does not shift company into title.
 *
 * @param {string} text
 * @returns {Array<{url: string, company: string, title: string, location: string, posted: string|null, line: string}>}
 */
export function parsePendingRows(text) {
  const rows = [];
  let inProcessed = false;
  for (const line of String(text || '').split('\n')) {
    if (/^##\s/.test(line.trim())) inProcessed = PROCESSED_RE.test(line.trim());
    if (inProcessed) continue;
    const m = PENDING_ITEM_RE.exec(line.trim());
    if (!m) continue;
    const [, url, rest] = m;
    // The scanner escapes `\`, `[` and `]` in each cell (sanitizeMarkdownField);
    // undone here so "Designer \[SK-29710\]" reaches the mail and the page as written.
    // Only the empty cell before the first `|` goes: a blank location holds its
    // place, or the salary after it reads as the location.
    const cells = rest.split('|').map(c => unescapeMarkdownField(c.trim())).filter((c, i) => c || i > 0);
    const positional = [];
    const labeled = {};
    for (const cell of cells) {
      const lm = LABELED_RE.exec(cell);
      if (lm) labeled[lm[1].toLowerCase()] = lm[2].trim();
      else positional.push(cell);
    }
    rows.push({
      url,
      company: positional[0] || '',
      title: positional[1] || '',
      location: positional[2] || '',
      posted: labeled.posted || null,
      line: line.trim(),
    });
  }
  return rows;
}

/**
 * Attach a lane to each pending row. Deterministic — no model call.
 *
 * A row no lane claims is not dropped: the original AI/front-end targeting has
 * no lane of its own and is carried in the `core` bucket, uncapped except by
 * the global budget.
 *
 * @param {Array<object>} rows
 * @param {Array<object>} lanes
 * @returns {Array<object>} rows with `lane` and `laneKeywords`
 */
export function classifyRows(rows, lanes) {
  return rows.map((row) => {
    const hit = row.title ? laneForTitle(row.title, lanes) : null;
    return { ...row, lane: hit ? hit.id : 'core', laneKeywords: hit ? hit.keywords : [] };
  });
}

/**
 * Choose which rows get a full evaluation this run.
 *
 * Two budgets, both enforced: each lane's own `max_evaluations`, and the global
 * `--max-evals`. Lanes are interleaved round-robin so a lane with 200 fresh
 * postings cannot starve one with 3 — the point of lanes is that every family
 * makes progress every run.
 *
 * Pure and stable: same input, same output, so a resumed run dispatches exactly
 * the same set.
 *
 * @param {Array<object>} rows - classified rows
 * @param {{maxEvals: number, lanes: Array<object>}} opts
 * @returns {Array<object>}
 */
export function selectForEvaluation(rows, { maxEvals, lanes = [] }) {
  const capById = new Map(lanes.map(l => [l.id, l.max_evaluations == null ? Infinity : Number(l.max_evaluations)]));
  const buckets = new Map();
  for (const row of rows) {
    if (!buckets.has(row.lane)) buckets.set(row.lane, []);
    buckets.get(row.lane).push(row);
  }
  // Freshest first, then URL — a total order, so the selection never depends on
  // the order rows happened to appear in the file.
  for (const list of buckets.values()) {
    list.sort((a, b) => (b.posted || '').localeCompare(a.posted || '') || a.url.localeCompare(b.url));
  }
  // Lane order follows lanes.yml, with `core` last: a declared family is the
  // reason this machinery exists, so it gets first pick of a tight budget.
  const order = [...lanes.map(l => l.id).filter(id => buckets.has(id)),
                 ...[...buckets.keys()].filter(id => !capById.has(id))];

  const picked = [];
  const taken = new Map();
  let progress = true;
  while (picked.length < maxEvals && progress) {
    progress = false;
    for (const id of order) {
      if (picked.length >= maxEvals) break;
      const list = buckets.get(id) || [];
      const n = taken.get(id) || 0;
      if (n >= list.length) continue;
      if (n >= (capById.get(id) ?? Infinity)) continue;
      picked.push(list[n]);
      taken.set(id, n + 1);
      progress = true;
    }
  }
  return picked;
}

// ── Stages ───────────────────────────────────────────────────────────────────

function runNode(script, args, { dryRun, label }) {
  if (dryRun) { console.log(`   [dry-run] would run: node ${script} ${args.join(' ')}`); return 0; }
  console.log(`   node ${script} ${args.join(' ')}`);
  const res = spawnSync(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, stdio: 'inherit' });
  // check-liveness.mjs exits 1 when anything is expired or uncertain — that is
  // its normal reporting channel, not a failure of the stage.
  if (res.error) throw new Error(`${label}: ${res.error.message}`);
  return res.status ?? 0;
}

/** True when url's host is one of hosts or a subdomain of one. */
export function skipsHost(url, hosts) {
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return hosts.some(s => h === s || h.endsWith(`.${s}`));
}

/**
 * Runs check-liveness.mjs with its stdout passed through, and reports whether it
 * reached its Results line. The exit code cannot say: 1 is its normal report and
 * also what node returns when it dies, an import that fails to load included, so
 * a run that never finished a URL looked exactly like one that found dead
 * postings. Its verdicts are only written at the end, so an unfinished run left
 * nothing behind.
 */
// One URL's worst legitimate silence is about 8 min: the API rung, a headed
// launch, and two browser checks at CHECK_DEADLINE_MS each.
export const LIVENESS_STALL_MS = 20 * 60_000;

export function runLiveness(args, script = join(ROOT, 'check-liveness.mjs'), { stallMs = LIVENESS_STALL_MS } = {}) {
  console.log(`   node check-liveness.mjs ${args.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: ['inherit', 'pipe', 'inherit'] });
    let tail = '', finished = false, stalled = false;
    // Last resort behind the per-URL deadline: a run that prints nothing for
    // stallMs before its Results line is killed with its browsers, so the chain
    // after it still runs. Disarmed at Results, so the writes that follow it
    // are never cut off.
    const kill = () => {
      stalled = true;
      console.error(`   check-liveness printed nothing for ${stallMs / 60000} min; killed`);
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      else child.kill('SIGKILL');
    };
    let timer = setTimeout(kill, stallMs);
    child.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      const seen = tail + chunk;
      if (/(^|\n)Results: /.test(seen)) finished = true;
      tail = seen.slice(-16);
      clearTimeout(timer);
      if (!finished) timer = setTimeout(kill, stallMs);
    });
    // A spawn failure never closes, so the armed timer would hold the process
    // for stallMs and then taskkill an undefined pid.
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', status => {
      clearTimeout(timer);
      resolve(stalled ? { status, finished, stalled } : { status, finished });
    });
  });
}

function readPipeline() {
  if (!existsSync(PIPELINE_PATH)) {
    console.error(`No pipeline at ${PIPELINE_PATH} — nothing to conduct.`);
    process.exit(1);
  }
  return readFileSync(PIPELINE_PATH, 'utf-8');
}

async function main() {
  const args = process.argv.slice(2);
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(`swarm.mjs — end-to-end conductor (phase 1: triage + lane plan)

  --dry-run          print the plan; run nothing that writes
  --scan             run a discovery scan first (off by default — it is the slow stage)
  --since <days>     scan window; use a wide one the first time a new lane runs,
                     because max_posting_age_days also truncates pagination
  --stale <days>     retire pending entries older than this (prune-pipeline.mjs)
  --max-age <days>   retire pending entries first seen longer ago than this;
                     entries outside portals.yml's location_filter always go
  --liveness-skip <hosts>  leave these hosts out of the liveness check (comma list);
                     exits 3 if check-liveness dies before its Results line,
                     4 if it was killed for printing nothing for 20 min
  --max-evals <n>    global cap on evaluations this run (default 10)
  --check-lanes      report lane registration drift and exit
`);
    return;
  }

  const dryRun = hasFlag(args, '--dry-run');
  const maxEvals = Number(flagValue(args, '--max-evals') || 10);
  const staleDays = flagValue(args, '--stale');
  const maxAge = flagValue(args, '--max-age');
  const since = flagValue(args, '--since');

  // ── Stage 0: preflight ────────────────────────────────────────────────────
  console.log('\n▸ stage 0 — preflight');
  const lanes = loadLanes();
  console.log(`   lanes: ${lanes.map(l => l.id).join(', ') || '(none configured)'}`);
  const findings = checkLaneRegistration(lanes);
  for (const f of findings) console.log(`   ${f.severity === 'error' ? '❌' : '⚠️ '} [${f.lane}] ${f.site}: ${f.message}`);
  const errors = findings.filter(f => f.severity === 'error');
  if (hasFlag(args, '--check-lanes')) process.exit(errors.length ? 1 : 0);
  if (errors.length) {
    // A lane registered on the scan side but not the evaluation side is worse
    // than an unregistered one: the postings arrive and are scored as some
    // other archetype, and the report looks perfectly plausible.
    console.error(`\n${errors.length} lane registration error(s) — fix these before spending a full evaluation.`);
    process.exit(1);
  }
  runNode('cv-sync-check.mjs', [], { dryRun, label: 'cv-sync-check' });

  // ── Stage 1: discover ─────────────────────────────────────────────────────
  if (hasFlag(args, '--scan')) {
    console.log('\n▸ stage 1 — discover');
    const scanStatus = runNode('scan.mjs', since ? ['--since', String(since)] : [], { dryRun, label: 'scan' });
    // Every scan failure exits non-zero (2: no board could be read). The runner
    // mails only after a clean swarm, and a mail now would read as a quiet day,
    // so stop here with 2, which it does not carry on from as it does 3 and 4.
    if (scanStatus) {
      console.error(`   ❌ scan.mjs exited ${scanStatus}, so liveness, prune and the plan were skipped`);
      process.exitCode = 2;
      return;
    }
  }

  // ── Stage 2: liveness (zero tokens, no browser) ───────────────────────────
  console.log('\n▸ stage 2 — liveness');
  const pendingBefore = parsePendingRows(readPipeline());
  const skipHosts = String(flagValue(args, '--liveness-skip') ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  const toCheck = pendingBefore.filter(r => !skipsHost(r.url, skipHosts));
  const skippedNote = skipHosts.length ? `, ${pendingBefore.length - toCheck.length} on ${skipHosts.join(', ')} skipped` : '';
  console.log(`   ${pendingBefore.length} pending URL(s)${skippedNote}`);
  let livenessDied = false;
  if (toCheck.length) {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-'));
    const urlFile = join(dir, 'pending.txt');
    writeFileSync(urlFile, toCheck.map(r => r.url).join('\n') + '\n');
    const livenessArgs = ['--api-only', '--file', urlFile];
    if (dryRun) runNode('check-liveness.mjs', livenessArgs, { dryRun, label: 'check-liveness' });
    else {
      const { status, finished, stalled } = await runLiveness(livenessArgs);
      if (!finished) {
        console.error(stalled
          ? `   ❌ check-liveness.mjs was silent for ${LIVENESS_STALL_MS / 60000} min and was killed, so no verdict was recorded`
          : `   ❌ check-liveness.mjs exited ${status} before its Results line, so no verdict was recorded`);
        livenessDied = stalled ? 4 : 3;
      }
    }
  }

  // ── Stage 3: prune ────────────────────────────────────────────────────────
  console.log('\n▸ stage 3 — prune');
  runNode('prune-pipeline.mjs', [
    ...(dryRun ? ['--dry-run'] : []),
    ...(staleDays ? ['--stale', String(staleDays)] : []),
    ...(maxAge ? ['--max-age', String(maxAge)] : []),
    '--location', '--quiet',
  ], { dryRun: false, label: 'prune-pipeline' });

  // ── Stage 4a: lane classification ─────────────────────────────────────────
  console.log('\n▸ stage 4a — lane classification');
  const rows = classifyRows(parsePendingRows(readPipeline()), lanes);
  const counts = new Map();
  for (const r of rows) counts.set(r.lane, (counts.get(r.lane) || 0) + 1);
  for (const [id, n] of counts) console.log(`   ${id.padEnd(8)} ${n}`);
  const untitled = rows.filter(r => !r.title).length;
  if (untitled) console.log(`   (${untitled} row(s) carry no title — they can only land in "core" until a scan fills one in)`);

  const selected = selectForEvaluation(rows, { maxEvals, lanes });
  console.log(`\n▸ plan — ${selected.length} of ${rows.length} pending row(s) selected (cap ${maxEvals})`);
  for (const r of selected) {
    console.log(`   [${r.lane}] ${r.posted || '          '}  ${(r.title || '(no title)').slice(0, 48).padEnd(48)} ${r.url}`);
  }
  console.log('\nPhase 1 stops here: nothing is evaluated, nothing is submitted.');
  // Distinct from 1 (lane drift, no pipeline): scan and prune did run, so a
  // caller can carry on without the liveness verdicts. 4 says the stall guard
  // killed it, so a hang and a crash read differently in the run log.
  if (livenessDied) process.exitCode = livenessDied;
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => { console.error('Fatal:', err.message); process.exit(1); });
}
