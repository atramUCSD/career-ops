// An entry's `ignore_posted_date: true`, through the real scan. Palantir's Lever
// board dates a posting by when the req was opened, so every 45-day limit cut
// live roles: max_posting_age_days, the runner's --since 45 and prune --stale 45.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { SCAN_HISTORY_COLUMNS } from '../lib/scan-history-columns.mjs';

function run(entryExtra) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-req-date-'));
  const env = { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml') };
  const node = (...args) => execFileSync(NODE, [join(ROOT, args[0]), ...args.slice(1)], { cwd: dir, env, encoding: 'utf-8', stdio: 'pipe' });
  try {
    mkdirSync(join(dir, 'data'));
    writeFileSync(join(dir, 'data', 'pipeline.md'), '# Pipeline\n\n');
    // An earlier scan cut the posting and recorded its date.
    const cells = { url: 'https://careers.example.com/jobs/1', first_seen: '2026-01-05', portal: 'local-parser', title: 'Web Application Developer', company: 'Old Req Co', status: 'skipped_title', location: 'Palo Alto, CA', posted_at: '2024-03-05' };
    const columns = SCAN_HISTORY_COLUMNS;
    writeFileSync(join(dir, 'data', 'scan-history.tsv'), `${columns.join('\t')}\n${columns.map(c => cells[c] ?? '').join('\t')}\n`);
    writeFileSync(join(dir, 'portals.yml'), `max_posting_age_days: 45
title_filter:
  positive: ["Developer"]
tracked_companies:
  - name: Old Req Co
    careers_url: https://careers.example.com/jobs
${entryExtra}    parser:
      command: node
      script: tests/fixtures/old-req-board.mjs
`);
    const rows = () => readFileSync(join(dir, 'data', 'pipeline.md'), 'utf-8').split('\n').filter(l => l.startsWith('- [ ]'));
    node('scan.mjs', '--since', '45');
    const scanned = rows();
    node('prune-pipeline.mjs', '--stale', '45');
    return { scanned, pruned: rows() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('without the flag the req date ages the posting out', () => {
  assert.deepEqual(run('').scanned, []);
});

test('with the flag the posting is kept as undated, and its req date is a note', () => {
  const { scanned, pruned } = run('    ignore_posted_date: true\n');
  assert.equal(scanned.length, 1);
  assert.match(scanned[0], /\| note: req opened 2024-03-05$/);
  assert.doesNotMatch(scanned[0], /posted:/);
  assert.deepEqual(pruned, scanned, 'prune --stale keeps it');
});
