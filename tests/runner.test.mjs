// runner — the scheduled chains' orchestration, with a fake exec. Which stages
// run, in what order, and which failure stops what, for the owner and for both
// kinds of profile layer. The general persona is the separate layer (it has its
// own config/alerts.yml); a profile without one is a projection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { alert, sweep, sync, tsvLog, installScript, renderStatus, statusData, home, warm, WEB } from '../runner.mjs';

const fixture = fileURLToPath(new URL('./fixtures/personas/general', import.meta.url));

// apply-prep runs after the owner mail, never before it.
const TAIL = `${join('apply-runner', 'chain.mjs')} daily`;

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'runner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(fixture, join(root, 'profiles', 'riley'), { recursive: true });
  mkdirSync(join(root, 'profiles', 'plain', 'config'), { recursive: true });
  return root;
}

/** exec that records each call and fails the ones whose argv starts with a listed prefix. */
function fakeExec(fail = []) {
  const calls = [];
  const exec = argv => {
    calls.push(argv.join(' '));
    return fail.some(f => argv.join(' ').startsWith(f)) ? 1 : 0;
  };
  return { exec, calls };
}

function fakeLog() {
  const rows = [];
  return { log: (stage, result) => rows.push(`${stage}: ${result}`), rows };
}

const layer = p => join('profiles', 'riley', p ?? '').replace(/[\\/]$/, '');

test('alert: full chain, owner then layers then hub, calendar, the owner mail, then apply-prep', t => {
  const root = setup(t);
  const { exec, calls } = fakeExec();
  const { log, rows } = fakeLog();
  assert.equal(alert({ exec, log, root }), 0);
  assert.deepEqual(calls.map(c => c.replace(/--file \S+/, '--file <pending>')), [
    'swarm.mjs --scan --since 45 --stale 45 --max-age 14 --liveness-skip linkedin.com',
    'enrich-jd.mjs --skip linkedin.com',
    'build-artifact.mjs',
    `build-artifact.mjs --as-profile plain --out ${join('output', 'pipeline-plain.html')}`,
    'profiles.mjs run riley scan.mjs --since 45',
    'profiles.mjs run riley check-liveness.mjs --api-only --file <pending>',
    'profiles.mjs run riley prune-pipeline.mjs --location --max-age 14 --quiet',
    'profiles.mjs run riley enrich-jd.mjs --skip linkedin.com',
    `build-artifact.mjs --root ${layer()}`,
    `notify-email.mjs --root ${layer()}`,
    'build-hub.mjs',
    'calendar-alert.mjs',
    'notify-email.mjs',
    TAIL,
  ]);
  assert.deepEqual(rows, ['profile riley: ok', 'run: ok']);
});

test('alert: a layer gets a liveness pass of its own pending URLs, without LinkedIn, and only a timeout is logged', t => {
  const root = setup(t);
  const pipe = join(root, 'profiles', 'riley', 'data', 'pipeline.md');
  writeFileSync(pipe, '## Pending\n- [ ] https://jobs.example.test/1 | Acme | Designer\n- [ ] https://www.linkedin.com/jobs/view/2 | Beta | Engineer\n');
  let listed = null, opts = null;
  const calls = [];
  const exec = (argv, o) => {
    calls.push(argv.join(' '));
    if (argv.includes('check-liveness.mjs')) {
      listed = readFileSync(argv.at(-1), 'utf-8');
      opts = o;
      return 124;
    }
    return 0;
  };
  const { log, rows } = fakeLog();
  assert.equal(alert({ exec, log, root }), 0);
  assert.equal(listed, 'https://jobs.example.test/1\n');
  assert.ok(opts?.timeout > 0);
  assert.ok(!existsSync(calls.find(c => c.includes('check-liveness')).split(' ').at(-1)), 'the temp list is removed');
  assert.ok(rows.some(r => /^profile riley liveness: FAILED - stalled/.test(r)));
  assert.ok(rows.includes('profile riley: ok'), 'a stalled liveness pass does not cost the layer its mail');

  // A layer with nothing pending skips the pass.
  writeFileSync(pipe, '## Pending\n- [ ] https://www.linkedin.com/jobs/view/2 | Beta | Engineer\n');
  const quiet = fakeExec();
  alert({ exec: quiet.exec, log: fakeLog().log, root });
  assert.ok(!quiet.calls.some(c => c.includes('check-liveness')));
});

test('alert: a failed apply-prep is logged and the run still succeeds; a failed owner mail never reaches it', t => {
  const a = fakeExec([TAIL]);
  const la = fakeLog();
  assert.equal(alert({ exec: a.exec, log: la.log, root: setup(t) }), 0);
  assert.deepEqual(la.rows.slice(-2), ['run: ok', 'apply-prep: FAILED - continuing']);

  const b = fakeExec(['notify-email.mjs']);
  assert.equal(alert({ exec: b.exec, log: fakeLog().log, root: setup(t) }), 1);
  assert.ok(!b.calls.includes(TAIL));
});

test('alert: a failed scan stops everything but a notice that it stopped, so no posting is marked seen unmailed', t => {
  const { exec, calls } = fakeExec(['swarm.mjs']);
  const { log, rows } = fakeLog();
  assert.equal(alert({ exec, log, root: setup(t) }), 1);
  assert.deepEqual(calls, [
    'swarm.mjs --scan --since 45 --stale 45 --max-age 14 --liveness-skip linkedin.com',
    'notify-email.mjs --failure the scan step failed, so no alert went out',
  ]);
  assert.deepEqual(rows, ['triage: FAILED - snapshot and alert skipped']);
});

test('alert: a liveness check that died is logged and the mail still goes', t => {
  const calls = [];
  const exec = argv => (calls.push(argv[0]), argv[0] === 'swarm.mjs' ? 3 : 0);
  const { log, rows } = fakeLog();
  assert.equal(alert({ exec, log, root: setup(t) }), 0);
  assert.deepEqual(calls.slice(-2), ['notify-email.mjs', join('apply-runner', 'chain.mjs')]);
  assert.deepEqual(rows, ['liveness: FAILED - continuing', 'profile riley: ok', 'run: ok']);

  const stalled = fakeLog();
  assert.equal(alert({ exec: argv => (argv[0] === 'swarm.mjs' ? 4 : 0), log: stalled.log, root: setup(t) }), 0);
  assert.equal(stalled.rows[0], 'liveness: FAILED - stalled 20 min, killed - continuing');
});

test('alert: a failed owner page skips the mail; failed reads, hub and calendar do not', t => {
  const a = fakeExec(['build-artifact.mjs']);
  const la = fakeLog();
  assert.equal(alert({ exec: a.exec, log: la.log, root: setup(t) }), 1);
  assert.deepEqual(a.calls.filter(c => c.startsWith('notify-email')), ['notify-email.mjs --failure the pipeline page did not build, so no alert went out']);
  assert.deepEqual(la.rows, ['artifact: FAILED - alert skipped']);

  const b = fakeExec(['enrich-jd.mjs', 'build-hub.mjs', 'calendar-alert.mjs']);
  const lb = fakeLog();
  assert.equal(alert({ exec: b.exec, log: lb.log, root: setup(t) }), 0);
  assert.deepEqual(b.calls.slice(-2), ['notify-email.mjs', TAIL]);
  assert.deepEqual(lb.rows, ['enrich: FAILED - continuing', 'profile riley: ok', 'hub: FAILED - continuing', 'calendar: FAILED - continuing', 'run: ok']);
});

test('alert: a layer whose scan or page fails is not mailed, and the owner still is', t => {
  for (const [stage, row] of [
    ['profiles.mjs run riley scan.mjs', 'profile riley scan: FAILED - mail skipped'],
    // alert.cmd never checked this one and mailed with the previous run's page.
    [`build-artifact.mjs --root ${layer()}`, 'profile riley artifact: FAILED - mail skipped'],
  ]) {
    const { exec, calls } = fakeExec([stage]);
    const { log, rows } = fakeLog();
    assert.equal(alert({ exec, log, root: setup(t) }), 0);
    assert.ok(!calls.includes(`notify-email.mjs --root ${layer()}`), stage);
    assert.ok(calls.some(c => c.startsWith('notify-email.mjs --failure the riley profile')), stage);
    assert.deepEqual(calls.slice(-2), ['notify-email.mjs', TAIL]);
    assert.deepEqual(rows, [row, 'run: ok']);
  }
});

test('alert: a failed layer mail or projection is logged and the chain goes on; a failed owner mail fails the run', t => {
  const a = fakeExec([`notify-email.mjs --root`, 'build-artifact.mjs --as-profile']);
  const la = fakeLog();
  assert.equal(alert({ exec: a.exec, log: la.log, root: setup(t) }), 0);
  assert.deepEqual(la.rows, ['profile plain: FAILED - continuing', 'profile riley alert: FAILED - continuing', 'run: ok']);

  const b = fakeExec(['notify-email.mjs']);
  const lb = fakeLog();
  assert.equal(alert({ exec: b.exec, log: lb.log, root: setup(t) }), 1);
  // The notice goes through the same mail script, so it fails here too and is logged.
  assert.deepEqual(lb.rows.slice(-2), ['alert: FAILED - state left untouched, next run re-alerts', 'failure-notice: FAILED']);
});

test('sweep: liveness findings are not failures, the pending list is the pipeline, a resume flag only after an interrupted sweep', async t => {
  const root = setup(t);
  mkdirSync(join(root, 'data'), { recursive: true });
  cpSync(join(fixture, 'data', 'pipeline.md'), join(root, 'data', 'pipeline.md'));
  let listed = '';
  const { exec, calls } = fakeExec();
  const liveness = async args => {
    calls.push(`check-liveness.mjs ${args.join(' ')}`);
    listed = readFileSync(args[1], 'utf-8');
    return { status: 1, finished: true };
  };
  const { log, rows } = fakeLog();
  assert.equal(await sweep({ exec, log, root, liveness }), 0);
  assert.equal(calls[0], 'scan-ats-full.mjs --since 10');
  assert.deepEqual(calls.slice(1).map(c => c.split(' ')[0]), ['scan-hn.mjs', 'check-liveness.mjs', 'snapshot-data.mjs', 'prune-pipeline.mjs', 'compact-data.mjs', 'upstream-trial-merge.mjs', 'profiles.mjs']);
  assert.equal(calls.at(-1), 'profiles.mjs run riley scan-ats-full.mjs --since 10');
  assert.equal(listed.trim().split('\n').length, 10);
  assert.match(listed, /^https:\/\/boards\.greenhouse\.io\/acmedata\/jobs\/1$/m);
  assert.deepEqual(rows, ['sweep: ok']);

  const died = fakeExec();
  const ld = fakeLog();
  assert.equal(await sweep({ exec: died.exec, log: ld.log, root, liveness: async () => ({ status: 1, finished: false }) }), 0);
  assert.equal(died.calls.at(-4), 'prune-pipeline.mjs --stale 45 --location --max-age 14 --quiet');
  assert.deepEqual(ld.rows, ['sweep-liveness: FAILED - continuing', 'sweep: ok']);

  const ls = fakeLog();
  await sweep({ exec: fakeExec().exec, log: ls.log, root, liveness: async () => ({ status: null, finished: false, stalled: true }) });
  assert.equal(ls.rows[0], 'sweep-liveness: FAILED - stalled 20 min, killed - continuing');

  mkdirSync(join(root, 'data', 'cache'), { recursive: true });
  writeFileSync(join(root, 'data', 'cache', 'ats-full-checkpoint.json'), '{}');
  const again = fakeExec(['scan-hn.mjs']);
  const l2 = fakeLog();
  const finishing = argv => { rmSync(join(root, 'data', 'cache', 'ats-full-checkpoint.json'), { force: true }); return again.exec(argv); };
  assert.equal(await sweep({ exec: finishing, log: l2.log, root }), 1);
  assert.deepEqual(again.calls, ['scan-ats-full.mjs --since 10 --resume-if-compatible', 'scan-hn.mjs']);
  assert.deepEqual(l2.rows, ['sweep-hn: FAILED - liveness and prune skipped']);
});

test('sweep: a parked source gets one more pass, and last week\'s checkpoint never stands in for this week', async t => {
  const root = setup(t);
  const cp = join(root, 'data', 'cache', 'ats-full-checkpoint.json');
  mkdirSync(dirname(cp), { recursive: true });
  const liveness = async () => ({ status: 0, finished: true });
  const SCAN = 'scan-ats-full.mjs --since 10';
  /** Runs a sweep whose nth ATS pass leaves (true) or clears (false) the checkpoint. */
  const run = async leaves => {
    const { exec, calls } = fakeExec();
    const { log, rows } = fakeLog();
    const passes = [...leaves];
    const code = await sweep({ root, log, liveness, exec: argv => {
      if (argv[0] === 'scan-ats-full.mjs') passes.shift() ? writeFileSync(cp, '{}') : rmSync(cp, { force: true });
      return exec(argv);
    } });
    assert.equal(code, 0);
    return { calls: calls.filter(c => c.startsWith('scan-ats-full')), rows };
  };

  const recovered = await run([true, false]);
  assert.deepEqual(recovered, { calls: [SCAN, `${SCAN} --resume-if-compatible`], rows: ['sweep: ok'] });

  const parked = await run([true, true]);
  assert.equal(parked.calls.length, 2);
  assert.match(parked.rows[0], /^sweep-ats: FAILED - .*rate-limited.*continuing$/);

  const lastWeek = new Date(Date.now() - 6 * 86_400_000);
  writeFileSync(cp, '{}');
  utimesSync(cp, lastWeek, lastWeek);
  const weekly = await run([false, false]);
  assert.deepEqual(weekly, { calls: [`${SCAN} --resume`, SCAN], rows: ['sweep: ok'] });
});

test('sweep: a profile with its own alerts gets its own sweep after the owner, resumed if interrupted, never fatal', async t => {
  const root = setup(t);
  mkdirSync(join(root, 'profiles', 'riley', 'data', 'cache'), { recursive: true });
  writeFileSync(join(root, 'profiles', 'riley', 'data', 'cache', 'ats-full-checkpoint.json'), '{}');
  const { exec, calls } = fakeExec(['profiles.mjs run riley scan-ats-full.mjs']);
  const { log, rows } = fakeLog();
  assert.equal(await sweep({ exec, log, root, liveness: async () => ({ status: 0, finished: true }) }), 0);
  assert.equal(calls.at(-1), 'profiles.mjs run riley scan-ats-full.mjs --since 10 --resume-if-compatible');
  assert.ok(!calls.some(c => c.includes('run plain')));
  assert.deepEqual(rows, ['profile riley sweep-ats: FAILED - continuing', 'sweep: ok']);
});

test('sync: needs .env, which node reads itself; only failures are logged', t => {
  const root = setup(t);
  const a = fakeExec();
  const la = fakeLog();
  assert.equal(sync({ exec: a.exec, log: la.log, root }), 1);
  assert.deepEqual([a.calls, la.rows], [[], ['sync: FAILED - no .env']]);

  writeFileSync(join(root, '.env'), '');
  const b = fakeExec();
  const lb = fakeLog();
  assert.equal(sync({ exec: b.exec, log: lb.log, root }), 0);
  assert.deepEqual([b.calls, lb.rows], [[`--env-file=.env ${join('cloud', 'sync-runner.mjs')} --once`], []]);
});

test('log: one header, then rows stamped with the run start in local time', t => {
  const root = setup(t);
  const now = new Date(2026, 9, 30, 7, 0, 5);
  const log = tsvLog(root, now);
  log('run', 'ok');
  log('hub', 'FAILED - continuing');
  assert.equal(readFileSync(join(root, 'data', 'alert-log.tsv'), 'utf-8'),
    'when\tstage\tresult\n2026-10-30T07:00:05\trun\tok\n2026-10-30T07:00:05\thub\tFAILED - continuing\n');
});

test('install: alert twice daily and the weekly sweep in local time, runnable on battery; sync only on request and never wakes the machine', () => {
  const ps = installScript('C:\\it\'s\\career-ops');
  assert.match(ps, /-TaskName 'career-ops-alert'.*-Argument 'alert'.*-Daily -At 07:00.*-Daily -At 19:00/);
  assert.match(ps, /-TaskName 'career-ops-sweep'.*-DaysOfWeek Sunday -At 03:00/);
  assert.match(ps, /-Execute 'C:\\it''s\\career-ops\\career-ops\.exe'/);
  assert.equal(ps.match(/-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/g).length, 3);
  const dash = ps.split('\n').find(l => l.includes('career-ops-dashboard'));
  assert.match(dash, /-Argument 'serve'.*-AtLogOn -User "\$env:USERDOMAIN\\\$env:USERNAME"/);
  assert.match(dash, /-RepetitionInterval \(New-TimeSpan -Minutes 5\).*-ExecutionTimeLimit \(New-TimeSpan -Minutes 10\)/);
  assert.doesNotMatch(dash, /WakeToRun/);
  // Local wall time, so the 07:00 run stays at 07:00 across a DST change.
  assert.equal(ps.match(/\(Local \(New-ScheduledTaskTrigger/g).length, 3);
  assert.ok(ps.split('\n').includes("function Local($t) { $t.StartBoundary = ([datetime]$t.StartBoundary).ToString('s'); $t }"));
  assert.doesNotMatch(ps, /career-ops-sync/);
  const sync = installScript('C:\\r', { sync: true }).split('\n').find(l => l.includes('career-ops-sync'));
  assert.match(sync, /-RepetitionInterval \(New-TimeSpan -Minutes 10\)/);
  assert.match(sync, /-ExecutionTimeLimit \(New-TimeSpan -Minutes 30\)/);
  assert.doesNotMatch(sync, /WakeToRun/);
});

test('status page: links only pages that exist, flags failures, escapes log text', t => {
  const root = setup(t);
  mkdirSync(join(root, 'output'), { recursive: true });
  writeFileSync(join(root, 'output', 'pipeline-artifact.html'), '');
  const log = tsvLog(root, new Date(2026, 9, 30, 7));
  log('profile riley scan', 'FAILED - <mail> skipped');
  const data = statusData(root, [{ name: 'career-ops-alert', last: '2026-10-30T07:00:00', result: 'exit 1', next: '2026-10-30T19:00:00' }]);
  assert.deepEqual(data.pages, [{ label: 'pipeline (you)', href: 'pipeline-artifact.html' }]);
  const html = renderStatus(data);
  assert.match(html, /Paste this page/);
  assert.match(html, /FAILED - &lt;mail> skipped/);
  assert.match(html, /class="bad">exit 1/);
  assert.ok(!existsSync(join(root, 'output', 'status.html')), 'rendering writes nothing');
});

test('status page: the banner follows each chain\'s latest run, not any failure in view', () => {
  const banner = rows => /A recent stage failed/.test(renderStatus({ tasks: [], rows, pages: [] }));
  const cleanAlert = [['2026-10-31T19:00:02', 'run', 'ok']];
  const failedAlert = [['2026-10-31T08:12:48', 'run', 'ok'], ['2026-10-31T08:12:48', 'calendar', 'FAILED - continuing']];
  const failedSweep = [['2026-10-25T03:00:00', 'sweep-liveness', 'FAILED - continuing'], ['2026-10-25T03:00:00', 'sweep', 'ok']];
  assert.ok(banner(failedAlert));
  assert.ok(!banner([...cleanAlert, ...failedAlert]));
  assert.ok(banner([...cleanAlert, ...failedSweep]));
  assert.ok(!banner([['2026-11-01T03:00:00', 'sweep', 'ok'], ...cleanAlert, ...failedSweep]));
});

test('home: reuses a running dashboard, starts one when none answers, falls back to the status page', async t => {
  const root = mkdtempSync(join(tmpdir(), 'runner-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clean = { tasks: [], rows: [['2026-10-31T19:00:02', 'run', 'ok']], pages: [] };
  const failed = { ...clean, rows: [['2026-10-31T08:12:48', 'calendar', 'FAILED - continuing']] };
  const status = join(root, 'output', 'status.html');
  const run = async ({ up, starts, data = clean, installed = true }) => {
    const opened = [];
    let started = 0, live = up;
    await home({
      root, data, wait: 3000, open: x => opened.push(x),
      probe: async () => live,
      start: () => { started++; live = starts; return installed; },
    });
    return { opened, started };
  };

  assert.deepEqual(await run({ up: true }), { opened: [WEB], started: 0 });
  assert.deepEqual(await run({ up: false, starts: true }), { opened: [WEB], started: 1 });
  assert.deepEqual(await run({ up: true, data: failed }), { opened: [WEB, status], started: 0 });
  assert.deepEqual(await run({ up: false, starts: false, installed: false }), { opened: [status], started: 1 });
  assert.ok(existsSync(status));
});

test('warm: loads the home and pipeline pages in turn, and a dead dashboard is not an error', async () => {
  const seen = [];
  await warm(async url => { seen.push(url); return { arrayBuffer: async () => new ArrayBuffer(0) }; });
  assert.deepEqual(seen, [`${WEB}/`, `${WEB}/pipeline`]);
  await warm(async () => { throw new Error('ECONNREFUSED'); });
});
