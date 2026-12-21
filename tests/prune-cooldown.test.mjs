// A pruned row used to come back: prune wrote only data/pruned-log.tsv, which the
// scanner never reads, so scan_history.recheck_after_days released the posting's
// old `added` row and the next scan listed it again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { cooldownStatus } from '../prune-pipeline.mjs';
import { collectSeenUrls } from '../scan.mjs';

const URL = 'https://careers.example.com/jobs/2/portal-developer';
const HEADER = 'url\tfirst_seen\tportal\ttitle\tcompany\tstatus';
const daysAgo = n => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

test('age and stale prunes cool down for 60 days, location for good, expired has its own log', () => {
  assert.equal(cooldownStatus('aged', '2026-12-20'), 'cooldown:2027-02-18');
  assert.equal(cooldownStatus('stale', '2026-12-20'), 'cooldown:2027-02-18');
  assert.equal(cooldownStatus('location', '2026-12-20'), 'cooldown:9999-12-31');
  assert.equal(cooldownStatus('expired', '2026-12-20'), null);
});

test('the seen set honours the cooldown past the recheck window, then lets the URL go', () => {
  const scanHistoryText = `${HEADER}\n${URL}\t2026-11-01\tx\tPortal Developer\tFixture Now\tadded\n${URL}\t2026-12-20\tprune-pipeline\tPortal Developer\tFixture Now\tcooldown:2027-02-18\n`;
  const pipelineText = `## Pending\n\n## Processed\n\n- [x] ${URL} | Fixture Now | Portal Developer — aged out\n`;
  const seenOn = today => collectSeenUrls({ scanHistoryText, pipelineText }, { recheckAfterDays: 30, today }).seen.size;
  assert.equal(seenOn('2027-02-17'), 1);
  assert.equal(seenOn('2027-02-18'), 0);
});

test('a scan inside the cooldown does not re-add a pruned URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prune-cooldown-'));
  const history = join(dir, 'data', 'scan-history.tsv');
  const pipeline = join(dir, 'data', 'pipeline.md');
  const env = { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml'), CAREER_OPS_PIPELINE: '' };
  const run = (script, ...args) => execFileSync(NODE, [join(ROOT, script), ...args], { cwd: dir, env, stdio: 'pipe', encoding: 'utf-8' });
  const pending = () => readFileSync(pipeline, 'utf-8').split('\n').filter(l => l.startsWith('- [ ]') && l.includes(URL)).length;
  try {
    mkdirSync(join(dir, 'data'));
    writeFileSync(pipeline, `# Pipeline\n\n## Pending\n\n- [ ] ${URL} | Fixture Now | Portal Developer | Austin, TX\n\n## Processed\n`);
    writeFileSync(history, `${HEADER}\n${URL}\t${daysAgo(40)}\tx\tPortal Developer\tFixture Now\tadded\n`);
    writeFileSync(join(dir, 'portals.yml'), `title_filter:
  positive: ["Portal Developer"]
scan_history:
  recheck_after_days: 30
  dedup_include_location: true
tracked_companies:
  - name: Fixture Now
    careers_url: https://careers.example.com/jobs
    parser:
      command: node
      script: tests/fixtures/locationless-board.mjs
`);
    run('prune-pipeline.mjs', '--max-age', '14', '--dry-run');
    assert.ok(!readFileSync(history, 'utf-8').includes('cooldown:'), 'a dry run writes no cooldown');

    run('prune-pipeline.mjs', '--max-age', '14');
    assert.equal(pending(), 0);
    const written = readFileSync(history, 'utf-8');
    assert.match(written, /portal-developer\t[\d-]+\tprune-pipeline\tPortal Developer\tFixture Now\tcooldown:\d{4}-\d\d-\d\d\b/);
    run('scan.mjs');
    assert.equal(pending(), 0, 'the cooldown holds the pruned URL out');

    // The control: without the cooldown row the same scan brings it back.
    writeFileSync(history, written.split('\n').filter(l => !l.includes('cooldown:')).join('\n'));
    run('scan.mjs');
    assert.equal(pending(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
