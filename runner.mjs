#!/usr/bin/env node
/**
 * runner.mjs — the scheduled chains as one Node entry point, so career-ops runs
 * on its own: Task Scheduler starts career-ops.exe, the exe starts this file,
 * and no terminal or model is involved.
 *
 *   node runner.mjs alert       scrape, triage, snapshot, mail (07:00 and 19:00)
 *   node runner.mjs sweep       weekly deep hydration (Sunday 03:00)
 *   node runner.mjs sync        one cloud sync pass (every 10 minutes, once deployed)
 *   node runner.mjs apply-prep  evaluate, tailor and build approval packets (tail of alert)
 *   node runner.mjs apply       submit the packets approved on /review (started by approve)
 *   node runner.mjs status      scheduled tasks and the latest log rows
 *   node runner.mjs home        open the web dashboard, starting it if needed (the exe's default)
 *   node runner.mjs serve       start the web dashboard if it is down, open nothing (the logon task)
 *   node runner.mjs stop        stop the web dashboard on port 3000
 *   node runner.mjs build-exe   compile scripts/launcher.cs to career-ops.exe
 *   node runner.mjs install [--sync] [--dry-run]
 *                               register the scheduled tasks on career-ops.exe
 *
 * scripts/alert.cmd and scripts/sweep.cmd are one-line shims onto this file, so
 * a task still registered on them runs the same chain. Every decision lives here
 * and in the stage scripts. The exe only finds node and this file, so a fix here
 * never needs a rebuild.
 *
 * alert, sweep and sync are deterministic and invoke no model. apply-prep has
 * the local dashboard run its evaluate and tailor workers under daily caps.
 * Nothing is submitted except by `apply`, and only after a per-packet approval
 * on /review (see apply-runner/chain.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LIVENESS_STALL_MS, parsePendingRows, runLiveness, skipsHost } from './swarm.mjs';

const STALLED = `stalled ${LIVENESS_STALL_MS / 60000} min, killed - `;
import { isMainModule } from './lib/is-main-module.mjs';
import { validateFlags } from './lib/cli-flags.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
export const EXE = 'career-ops.exe';
const LOG = join('data', 'alert-log.tsv');

/** Spawns `node <argv>` from the repo root and returns its exit code; 124 when `timeout` (ms) ran out. */
export const nodeExec = root => (argv, { timeout } = {}) => {
  const r = spawnSync(process.execPath, argv, { cwd: root, stdio: 'inherit', timeout });
  return r.error?.code === 'ETIMEDOUT' ? 124 : r.status ?? 1;
};

/**
 * A layer's pending URLs, LinkedIn left out as in the owner's run, in a temp
 * file for check-liveness --file. '' when there is nothing to check.
 */
export function layerLivenessFile(layerDir) {
  let text = '';
  try { text = readFileSync(join(layerDir, 'data', 'pipeline.md'), 'utf-8'); } catch { return ''; }
  const urls = parsePendingRows(text).map(r => r.url).filter(u => !skipsHost(u, ['linkedin.com']));
  if (!urls.length) return '';
  const file = join(mkdtempSync(join(tmpdir(), 'layer-liveness-')), 'pending.txt');
  writeFileSync(file, urls.join('\n') + '\n');
  return file;
}

/**
 * Appends `when stage result` rows to data/alert-log.tsv. Every row of one run
 * carries the run's start time, in local wall time with no zone, which is what
 * the .cmd chains wrote with (Get-Date).ToString('s'), so old and new rows sort
 * together.
 */
export function tsvLog(root, now = new Date()) {
  const file = join(root, LOG);
  const when = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  return (stage, result) => {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'when\tstage\tresult\n');
    }
    appendFileSync(file, `${when}\t${stage}\t${result}\n`);
  };
}

// A run that stops before its mail used to end in silence, which reads the
// same as "nothing new". This sends the owner a short notice instead; the
// notice's own failure is only logged.
function stopped(exec, log, what) {
  if (exec(['notify-email.mjs', '--failure', what])) log('failure-notice', 'FAILED');
}

const profileNames = root => {
  const dir = join(root, 'profiles');
  return existsSync(dir)
    ? readdirSync(dir).filter(n => statSync(join(dir, n)).isDirectory()).sort()
    : [];
};

/**
 * One scheduled run. A failed stage on the critical path stops the chain: a
 * failed scan must never be followed by a mail, which would report "no change"
 * and mark a day of postings as seen, so they would never appear in a later
 * mail. Everything off that path logs a row and the chain carries on.
 */
// The inbox is a short-lived feed: a posting not shortlisted or evaluated within
// this many days of first being seen leaves Pending (prune-pipeline.mjs --max-age).
const INBOX_MAX_AGE_DAYS = '14';
// LinkedIn descriptions read per profile per run, 3.5 s apart: about 2.5 minutes
// before the mail.
const LINKEDIN_READS = '40';

export function alert({ exec, log, root = ROOT }) {
  // swarm.mjs owns preflight, scan, liveness and prune, and exits non-zero on
  // lane registration drift, which is the right place for the chain to stop.
  // Its exit 3 means check-liveness died (4: killed by the stall guard): scan
  // and prune ran, so the mail is still right, only dead postings stay listed
  // until a liveness pass lands.
  // LinkedIn's guest endpoint is paced at 3.5 s a request, and ~3,300 pending
  // LinkedIn URLs held every run for over three hours, so they are left to the
  // weekly sweep.
  const triage = exec(['swarm.mjs', '--scan', '--since', '45', '--stale', '45', '--max-age', INBOX_MAX_AGE_DAYS, '--liveness-skip', 'linkedin.com']);
  if (triage === 3 || triage === 4) log('liveness', `FAILED - ${triage === 4 ? STALLED : ''}continuing`);
  else if (triage) {
    log('triage', 'FAILED - snapshot and alert skipped');
    stopped(exec, log, 'the scan step failed, so no alert went out');
    return 1;
  }
  // A title-only row is capped at 25 for a lane keyword and 62 for a target
  // title, so the mail depends on reading descriptions. Not fatal: an unread
  // row keeps its title-only score, and a later read that lifts it into a top
  // band mails it as "upgraded". LinkedIn gets a small budget, see enrich-jd.mjs.
  if (exec(['enrich-jd.mjs', '--linkedin', LINKEDIN_READS])) log('enrich', 'FAILED - continuing');
  if (exec(['build-artifact.mjs'])) {
    log('artifact', 'FAILED - alert skipped');
    stopped(exec, log, 'the pipeline page did not build, so no alert went out');
    return 1;
  }

  // A profile with its own config/alerts.yml is a separate user: its own scan,
  // pipeline, page and mail, under the same fail-stop rules as the owner. Any
  // other profile is a projection of the scan that just ran, so it is only a
  // second render. Neither may take the owner's mail down with it.
  for (const name of profileNames(root)) {
    const dir = join('profiles', name);
    if (!existsSync(join(root, dir, 'config', 'alerts.yml'))) {
      if (exec(['build-artifact.mjs', '--as-profile', name, '--out', join('output', `pipeline-${name}.html`)])) {
        log(`profile ${name}`, 'FAILED - continuing');
      }
      continue;
    }
    if (exec(['profiles.mjs', 'run', name, 'scan.mjs', '--since', '45'])) {
      log(`profile ${name} scan`, 'FAILED - mail skipped');
      stopped(exec, log, `the ${name} profile's scan failed, so its alert was skipped`);
      continue;
    }
    // Liveness as the owner's swarm runs it (API only, no LinkedIn), so the
    // prune below also drops the layer's dead postings, not only its old ones.
    // It writes the layer's data/expired-jobs.md. Exit 1 is its normal "found a
    // dead posting", so only the timeout is a failure here.
    // ponytail: spawnSync's timeout kills profiles.mjs, not the check-liveness it
    // started, and a crash reads as exit 1. runLiveness has the Results-line and
    // tree-kill guard, if alert() ever goes async.
    const pending = layerLivenessFile(join(root, dir));
    if (pending) {
      const live = exec(['profiles.mjs', 'run', name, 'check-liveness.mjs', '--api-only', '--file', pending], { timeout: LIVENESS_STALL_MS });
      rmSync(dirname(pending), { recursive: true, force: true });
      if (live === 124) log(`profile ${name} liveness`, `FAILED - ${STALLED}continuing`);
    }
    if (exec(['profiles.mjs', 'run', name, 'prune-pipeline.mjs', '--location', '--max-age', INBOX_MAX_AGE_DAYS, '--quiet'])) {
      log(`profile ${name} prune`, 'FAILED - continuing');
    }
    if (exec(['profiles.mjs', 'run', name, 'enrich-jd.mjs', '--linkedin', LINKEDIN_READS])) {
      log(`profile ${name} enrich`, 'FAILED - continuing');
    }
    // alert.cmd mailed even when this failed, attaching the previous run's page.
    if (exec(['build-artifact.mjs', '--root', dir])) {
      log(`profile ${name} artifact`, 'FAILED - mail skipped');
      stopped(exec, log, `the ${name} profile's pipeline page did not build, so its alert was skipped`);
      continue;
    }
    if (exec(['notify-email.mjs', '--root', dir])) log(`profile ${name} alert`, 'FAILED - continuing');
    else log(`profile ${name}`, 'ok');
  }

  if (exec(['build-hub.mjs'])) log('hub', 'FAILED - continuing');
  if (exec(['calendar-alert.mjs'])) log('calendar', 'FAILED - continuing');
  if (exec(['notify-email.mjs'])) {
    log('alert', 'FAILED - state left untouched, next run re-alerts');
    stopped(exec, log, 'the alert mail failed to compose or send');
    return 1;
  }
  log('run', 'ok');
  // After the mail, so a failure here can never hold it back.
  applyPrep({ exec, log });
  return 0;
}

/** Build approval packets for the day's top postings. Never fatal to its caller. */
export function applyPrep({ exec, log }) {
  if (exec([join('apply-runner', 'chain.mjs'), 'daily'])) log('apply-prep', 'FAILED - continuing');
  return 0;
}

/** Submit what /review approved. Only failures are logged, like sync. */
export function apply({ exec, log }) {
  if (exec([join('apply-runner', 'chain.mjs'), 'drain'])) {
    log('apply', 'FAILED');
    return 1;
  }
  return 0;
}

const OLD_CHECKPOINT_MS = 3 * 86_400_000;

/**
 * One profile's pass over the public ATS directories, as 'ok', 'parked' or 'failed'.
 *
 * scan-ats-full.mjs exits 0 when a vendor throttles it: it parks that source in
 * the checkpoint and finishes the rest. On 2026-12-13 that left Greenhouse at
 * company 4121 of 8333 under an `ok`. A resume also skips every source the
 * checkpoint lists as complete, however old it is, so resuming last week's
 * checkpoint would have dropped this week for the other eight. Hence:
 *   - a checkpoint from an earlier week is finished first, then this week gets
 *     a fresh sweep of its own;
 *   - a source parked during this run gets one more pass, by when the rest of
 *     the sweep has given the vendor hours to cool down.
 * A resume after an interruption is --resume-if-compatible because a plain
 * --resume exits 1 once portals.yml filters change, which failed every later
 * sweep until the checkpoint was deleted by hand (2026-12-13). For the old
 * checkpoint that exit is the right answer: the fresh sweep follows either way.
 * --since 10 overlaps a sweep that slipped a day.
 */
function sweepAts(exec, dir) {
  const checkpoint = join(dir, 'data', 'cache', 'ats-full-checkpoint.json');
  const scan = (...flags) => exec(['scan-ats-full.mjs', '--since', '10', ...flags]);
  const left = statSync(checkpoint, { throwIfNoEntry: false });
  const old = left && Date.now() - left.mtimeMs > OLD_CHECKPOINT_MS;
  if (old) scan('--resume');
  if (scan(...(left && !old ? ['--resume-if-compatible'] : []))) return 'failed';
  if (existsSync(checkpoint)) scan('--resume-if-compatible');
  return existsSync(checkpoint) ? 'parked' : 'ok';
}

const PARKED = 'FAILED - a job board system rate-limited us before every company was read, continuing';

/**
 * The weekly deep pass, kept off the daily run because its two stages are the
 * slow ones: scan-ats-full.mjs sweeps whole public ATS directories, and a full
 * liveness check falls back to Playwright, which is sequential by design.
 */
export async function sweep({ exec, log, root = ROOT, liveness = runLiveness }) {
  const ats = sweepAts(exec, root);
  if (ats === 'failed') {
    log('sweep-ats', 'FAILED - hn, liveness and prune skipped');
    return 1;
  }
  if (ats === 'parked') log('sweep-ats', PARKED);
  if (exec(['scan-hn.mjs'])) {
    log('sweep-hn', 'FAILED - liveness and prune skipped');
    return 1;
  }
  const urls = join(tmpdir(), 'career-ops-sweep-pending.txt');
  try {
    let text = '';
    try { text = readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'); } catch {}
    writeFileSync(urls, parsePendingRows(text).map(r => r.url).join('\n') + '\n');
  } catch {
    log('sweep-liveness', 'FAILED - could not build the pending URL list, prune skipped');
    return 1;
  }
  // check-liveness.mjs exits 1 whenever anything is expired or uncertain, and
  // also when it dies, so the exit code cannot be the guard: its Results line
  // is. A dead check recorded nothing, which leaves prune safe to run.
  const { finished, stalled } = await liveness(['--file', urls, '--throttle']);
  rmSync(urls, { force: true });
  if (!finished) log('sweep-liveness', `FAILED - ${stalled ? STALLED : ''}continuing`);
  // A dated, gzipped copy of the files prune and compact rewrite; never fatal.
  if (exec(['snapshot-data.mjs'])) log('sweep-snapshot', 'FAILED - continuing');
  if (exec(['prune-pipeline.mjs', '--stale', '45', '--location', '--max-age', INBOX_MAX_AGE_DAYS, '--quiet'])) {
    log('sweep-prune', 'FAILED');
    return 1;
  }
  // Keeps the two files the dashboard re-parses small; never fatal.
  if (exec(['compact-data.mjs'])) log('sweep-compact', 'FAILED - continuing');
  // Test-merges upstream in a throwaway worktree and writes
  // output/upstream-trial-merge.md; never commits or pushes, never fatal.
  if (exec(['upstream-trial-merge.mjs'])) log('sweep-upstream', 'FAILED - continuing');
  // A profile with its own alerts is a separate user with its own title
  // filter, so the owner's sweep finds nothing for it. After the owner's
  // chain, and never fatal to it. The profile's next alert prunes and mails.
  for (const name of profileNames(root)) {
    const dir = join(root, 'profiles', name);
    if (!existsSync(join(dir, 'config', 'alerts.yml'))) continue;
    const own = sweepAts(argv => exec(['profiles.mjs', 'run', name, ...argv]), dir);
    if (own !== 'ok') log(`profile ${name} sweep-ats`, own === 'parked' ? PARKED : 'FAILED - continuing');
  }
  log('sweep', 'ok');
  return 0;
}

/** One cloud pass. Only failures are logged: at one pass every 10 minutes, a success row would bury the run rows. */
export function sync({ exec, log, root = ROOT }) {
  // node reads .env itself, so the service token never passes through here.
  if (!existsSync(join(root, '.env'))) {
    log('sync', 'FAILED - no .env');
    return 1;
  }
  if (exec(['--env-file=.env', join('cloud', 'sync-runner.mjs'), '--once'])) {
    log('sync', 'FAILED');
    return 1;
  }
  return 0;
}

// ------------------------------------------------------------ status and home

const TASKS_PS = `Get-ScheduledTask -TaskName 'career-ops-*' -ErrorAction SilentlyContinue | ForEach-Object {
  $i = $_ | Get-ScheduledTaskInfo
  [pscustomobject]@{
    name = $_.TaskName
    action = ($_.Actions[0].Execute + ' ' + $_.Actions[0].Arguments).Trim()
    last = $(if ($i.LastRunTime) { $i.LastRunTime.ToString('s') } else { '' })
    result = $i.LastTaskResult
    next = $(if ($i.NextRunTime) { $i.NextRunTime.ToString('s') } else { '' })
  }
} | ConvertTo-Json -Compress`;

// Task Scheduler's own codes; anything else is the runner's exit code.
const RESULT = { 0: 'ok', 267009: 'running', 267011: 'not yet run' };

function readTasks() {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', TASKS_PS], { encoding: 'utf-8' });
  try {
    return [].concat(JSON.parse(r.stdout || '[]'))
      .map(t => ({ ...t, result: RESULT[t.result] ?? `exit ${t.result}` }));
  } catch {
    return [];
  }
}

export function statusData(root = ROOT, tasks = readTasks()) {
  const file = join(root, LOG);
  const rows = existsSync(file)
    ? readFileSync(file, 'utf-8').trimEnd().split('\n').slice(1).slice(-20).reverse().map(l => l.split('\t'))
    : [];
  // Links are relative to output/, where status.html is written.
  const pages = [['pipeline (you)', 'output/pipeline-artifact.html', 'pipeline-artifact.html'], ['hub', 'output/hub.html', 'hub.html']];
  for (const name of profileNames(root)) {
    pages.push([`${name} (own scan)`, `profiles/${name}/output/pipeline-artifact.html`, `../profiles/${name}/output/pipeline-artifact.html`]);
    pages.push([`${name} (projection)`, `output/pipeline-${name}.html`, `pipeline-${name}.html`]);
  }
  return { tasks, rows, pages: pages.filter(([, path]) => existsSync(join(root, path))).map(([label, , href]) => ({ label, href })) };
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** Whether any chain's latest run logged a failure. Rows are newest first. */
export function latestFailed(rows) {
  // Only each chain's latest run counts: a failure an alert has since run clean
  // past would otherwise hold the banner up for days, and a clean alert must
  // not hide a failed sweep. Every row of a run shares its stamp.
  const chain = r => /^(sweep|sync|apply)/.exec(r[1] || '')?.[0] ?? 'alert';
  const latest = {};
  for (const r of rows) latest[chain(r)] ??= r[0];
  return rows.some(r => /FAILED/.test(r[2] || '') && r[0] === latest[chain(r)]);
}

export function renderStatus({ tasks, rows, pages }, now = new Date()) {
  const failed = latestFailed(rows);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>career-ops status</title>
<style>
body { font: 15px/1.5 system-ui, sans-serif; margin: 24px auto; max-width: 860px; padding: 0 16px; color: #1b2126; background: #f6f7f5; }
h1 { font-size: 22px; } h2 { font-size: 16px; margin-top: 28px; }
table { border-collapse: collapse; width: 100%; font-size: 14px; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #d5dad6; vertical-align: top; }
th { color: #5b6670; font-weight: 600; }
.bad { color: #a12c2c; font-weight: 600; } .note { background: #e9ece7; padding: 10px 12px; border-left: 3px solid #2b5d8a; }
</style></head><body>
<h1>career-ops</h1>
<p>Written ${esc(now.toLocaleString())}.</p>
${failed ? '<p class="note">A recent stage failed. Paste this page, or data/alert-log.tsv, into the Claude session that maintains career-ops.</p>' : ''}
<h2>Pages</h2>
<ul>${pages.map(p => `<li><a href="${esc(p.href)}">${esc(p.label)}</a></li>`).join('') || '<li>none built yet</li>'}</ul>
<h2>Scheduled tasks</h2>
<table><tr><th>Task</th><th>Last run</th><th>Result</th><th>Next run</th></tr>
${tasks.map(t => `<tr><td>${esc(t.name)}</td><td>${esc(t.last)}</td><td${t.result === 'ok' ? '' : ' class="bad"'}>${esc(t.result)}</td><td>${esc(t.next)}</td></tr>`).join('\n') || '<tr><td colspan="4">none registered</td></tr>'}
</table>
<h2>Recent log rows</h2>
<table><tr><th>When</th><th>Stage</th><th>Result</th></tr>
${rows.map(([when, stage, result = '']) => `<tr><td>${esc(when)}</td><td>${esc(stage)}</td><td${/FAILED/.test(result) ? ' class="bad"' : ''}>${esc(result)}</td></tr>`).join('\n') || '<tr><td colspan="3">no runs logged yet</td></tr>'}
</table>
</body></html>
`;
}

function status(root) {
  const { tasks, rows } = statusData(root);
  for (const t of tasks) console.log(`${t.name}\tlast ${t.last || '-'}\t${t.result}\tnext ${t.next || '-'}\t${t.action}`);
  if (!tasks.length) console.log('no career-ops tasks registered');
  console.log(rows.map(r => r.join('\t')).join('\n') || 'no runs logged yet');
  return 0;
}

export const WEB = 'http://127.0.0.1:3000';

// Probes a static asset, not the home page: the page parses the data files on
// a cold cache and could miss the 5 s timeout under a scan, and a miss here
// starts a second server.
const answers = url => fetch(`${url}/icon.svg`, { signal: AbortSignal.timeout(5000) }).then(r => r.status < 500, () => false);

/** Load the heavy pages once after a chain rewrote the data files, so the
 *  dashboard's file caches are rebuilt now rather than on the next visit.
 *  Best effort: a dashboard that is down or slow is not a chain failure. */
export async function warm(get = url => fetch(url, { signal: AbortSignal.timeout(120_000) })) {
  for (const page of ['/', '/pipeline']) await get(WEB + page).then(r => r.arrayBuffer(), () => {}).catch(() => {});
}

function startWeb(root) {
  if (!existsSync(join(root, 'web', 'node_modules', 'next', 'package.json'))) return false;
  const out = openSync(join(root, 'data', 'web-log.txt'), 'a');
  // libuv puts every child it spawns in a job object that kills it when this
  // process exits, and a detached child gets no console, so each node it starts
  // would open a visible one. start /b runs ui-server as cmd's child instead:
  // outside the job (grandchildren break away silently) and on the launcher's
  // hidden console.
  spawn('cmd.exe', ['/d', '/c', 'start', '""', '/b', `"${process.execPath}"`, 'scripts/ui-server.mjs', '--no-open', '--prod'],
    { cwd: root, stdio: ['ignore', out, out], windowsHide: true, windowsVerbatimArguments: true }).unref();
  return true;
}

const openTarget = target => spawnSync('explorer.exe', [target]); // explorer exits 1 even on success

/**
 * Opens the web dashboard, starting it first when nothing answers on WEB. The
 * server stays up after this returns, until `stop` or a reboot. The status page
 * is written every time and opened too when a chain's latest run failed, or
 * alone when the dashboard never came up.
 */
export async function home({ root = ROOT, probe = answers, start = startWeb, open = openTarget, wait = 300_000, data = statusData(root) } = {}) {
  const out = join(root, 'output', 'status.html');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderStatus(data));
  let up = await probe(WEB);
  // A production server, so no page compiles on first visit. After an update
  // that touched web/, ui-server rebuilds first (about 2.5 min), hence the wait.
  if (!up && start(root)) {
    for (const end = Date.now() + wait; !up && Date.now() < end;) {
      await sleep(1000);
      up = await probe(WEB);
    }
  }
  if (up) open(WEB);
  if (!up || latestFailed(data.rows)) open(out);
  return 0;
}

// Only this checkout's Next counts: :3000 is also the default port of every other
// Next or CRA dev server, and /t /f would take that server's whole tree. The
// image name alone cannot tell them apart (they are all node.exe), so the
// command line must name this checkout's web/node_modules/next.
export function stop({ root = ROOT, run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf-8' }) } = {}) {
  const pids = [...new Set([...(run('netstat', ['-ano', '-p', 'TCP']).stdout || '').matchAll(/:3000\s+\S+\s+LISTENING\s+(\d+)/g)].map(m => m[1]))];
  if (!pids.length) {
    console.log('no dashboard running on port 3000');
    return 0;
  }
  const next = join(root, 'web', 'node_modules', 'next').toLowerCase();
  const ours = pids.filter(pid => {
    // pid is \d+ from the regex, so it is safe inside the filter string. Base64
    // because redirected PowerShell 5.1 writes the OEM code page, turning a
    // non-ASCII checkout path into U+FFFD; setting [Console]::OutputEncoding
    // instead would leave the caller's console on 65001 after PowerShell exits.
    const ps = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($p.Name, $p.CommandLine) -join [char]10))`;
    const who = Buffer.from((run('powershell', ['-NoProfile', '-Command', ps]).stdout || '').trim(), 'base64').toString().trim().toLowerCase();
    return who.startsWith('node.exe') && who.includes(next);
  });
  if (!ours.length) {
    console.error(`runner: port 3000 is held by PID ${pids.join(', ')}, not this checkout's dashboard; left running`);
    return 1;
  }
  // The listener is Next's server; the processes above it exit when it does.
  let code = 0;
  for (const pid of ours) {
    const r = run('taskkill', ['/pid', pid, '/t', '/f']);
    console.log((r.stdout || r.stderr || '').trim());
    code ||= r.status ?? 1;
  }
  return code;
}

// --------------------------------------------------------- exe and scheduling

export function buildExe(root = ROOT) {
  // csc 4.x ships with every Windows install. /target:winexe is the GUI
  // subsystem, so a scheduled run opens no console window.
  const csc = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!existsSync(csc)) {
    console.error(`runner: csc.exe not found at ${csc}`);
    return 1;
  }
  return spawnSync(csc, ['/nologo', '/target:winexe', `/out:${join(root, EXE)}`, join(root, 'scripts', 'launcher.cs')],
    { stdio: 'inherit' }).status ?? 1;
}

/** The PowerShell that registers the tasks; --dry-run prints it instead. -Force replaces a task of the same name. */
export function installScript(root = ROOT, { sync: withSync = false } = {}) {
  const q = s => `'${s.replace(/'/g, "''")}'`;
  const task = (name, arg, triggers, settings) => `Register-ScheduledTask -TaskName ${q(name)} -Force`
    + ` -Action (New-ScheduledTaskAction -Execute ${q(join(root, EXE))} -Argument ${q(arg)} -WorkingDirectory ${q(root)})`
    + ` -Trigger @(${triggers}) -Settings (New-ScheduledTaskSettingsSet ${settings}) | Out-Null`;
  // The schtasks defaults skip a run that starts on battery and stop one when
  // the charger is pulled, so an unplugged laptop at 07:00 missed the mail.
  const base = '-StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew';
  // New-ScheduledTaskTrigger stores StartBoundary as UTC ("…T14:00:00Z" for
  // 07:00 Pacific), which pins the trigger to that instant: after the DST change
  // 07:00 fires at 06:00. Rewritten as local time with no offset, it is read as
  // wall-clock time, the way schtasks registers it. Cutting the string instead
  // keeps the UTC digits and moves 07:00 to 14:00.
  const lines = [
    "function Local($t) { $t.StartBoundary = ([datetime]$t.StartBoundary).ToString('s'); $t }",
    task('career-ops-alert', 'alert',
      '(Local (New-ScheduledTaskTrigger -Daily -At 07:00)), (Local (New-ScheduledTaskTrigger -Daily -At 19:00))',
      `${base} -WakeToRun -ExecutionTimeLimit (New-TimeSpan -Hours 72)`),
    task('career-ops-sweep', 'sweep',
      '(Local (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 03:00))',
      `${base} -WakeToRun -ExecutionTimeLimit (New-TimeSpan -Hours 72)`),
    // The server outlives this task: startWeb hands it to cmd's start /b, so the
    // task ends when serve returns and the dashboard stays up until logoff. The
    // 5-minute repeat is the watchdog: serve probes first and returns at once when
    // the dashboard answers, so it only starts one after a crash or a `stop`.
    // 10 minutes covers serve's 5-minute wait for a rebuild.
    task('career-ops-dashboard', 'serve',
      '(New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))',
      `${base} -ExecutionTimeLimit (New-TimeSpan -Minutes 10)`),
  ];
  // No -WakeToRun: waking a sleeping laptop every 10 minutes costs battery for
  // a page nobody is reading. 30 minutes because a queued scan runs inside the pass.
  if (withSync) lines.push(task('career-ops-sync', 'sync',
    '(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10))',
    `${base} -ExecutionTimeLimit (New-TimeSpan -Minutes 30)`));
  return lines.join('\n');
}

function install(root, { sync: withSync, dryRun }) {
  const ps = installScript(root, { sync: withSync });
  if (dryRun) {
    console.log(ps);
    return 0;
  }
  if (!existsSync(join(root, EXE)) && buildExe(root)) return 1;
  return spawnSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'inherit' }).status ?? 1;
}

// ----------------------------------------------------------------------- CLI

const USAGE = `Usage: node runner.mjs [alert|sweep|sync|apply-prep|apply|status|home|stop|build-exe|install] [--sync] [--dry-run]
  alert       scrape, triage, snapshot, mail, then apply-prep
  sweep       weekly deep hydration
  sync        one cloud sync pass (needs .env)
  apply-prep  evaluate, tailor and build approval packets under the daily caps
  apply       submit the packets approved on /review
  status      scheduled tasks and the latest log rows
  home        open the web dashboard, starting it if needed (default)
  serve       start the web dashboard if it is down, open nothing
  stop        stop the web dashboard on port 3000
  build-exe   compile scripts/launcher.cs to ${EXE}
  install     register career-ops-alert, -sweep and -dashboard on ${EXE}; --sync adds
              career-ops-sync; --dry-run prints the PowerShell instead`;
const CHAINS = { alert, sweep, sync, 'apply-prep': applyPrep, apply };

export async function main(argv, root = ROOT) {
  validateFlags(argv, ['--sync', '--dry-run', '--help', '-h'], USAGE, { requireOperand: true });
  const [cmd = 'home', ...extra] = argv.filter(a => !a.startsWith('-'));
  if (extra.length) {
    console.error(`runner: unexpected ${extra.join(' ')}\n${USAGE}`);
    return 1;
  }
  if (CHAINS[cmd]) {
    const code = await CHAINS[cmd]({ exec: nodeExec(root), log: tsvLog(root), root });
    await warm();
    return code;
  }
  if (cmd === 'status') return status(root);
  if (cmd === 'home') return home({ root });
  if (cmd === 'serve') return home({ root, open: () => {} });
  if (cmd === 'stop') return stop();
  if (cmd === 'build-exe') return buildExe(root);
  if (cmd === 'install') return install(root, { sync: argv.includes('--sync'), dryRun: argv.includes('--dry-run') });
  console.error(`runner: unknown command ${cmd}\n${USAGE}`);
  return 1;
}

if (isMainModule(import.meta.url)) process.exit(await main(process.argv.slice(2)));
