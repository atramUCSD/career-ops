// workplace_policy.unknown_location: keep. A provider that publishes no location
// (the sitemap provider) had every row rejected as location_unknown, at scan and
// again at prune. The flag is opt-in; without it nothing changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { buildWorkplacePolicy } from '../providers/_country.mjs';
import { buildLocationFilter } from '../scan.mjs';
import { buildPolicy } from '../prune-pipeline.mjs';
import { parsePendingRows } from '../swarm.mjs';
import { buildScorer } from '../callback-score.mjs';

const base = { onsite_locations: ['San Francisco'], remote_countries: ['United States'] };
const keep = { ...base, unknown_location: 'keep' };
const URL = 'https://careers.example.com/jobs/1/platform-developer';

test('an empty location is kept only with the flag on', () => {
  for (const policy of [base, { ...base, unknown_location: 'reject' }]) {
    assert.deepEqual(buildWorkplacePolicy(policy)('', 'Developer'), { eligible: false, reason: 'location_unknown' });
    assert.equal(buildLocationFilter({ workplace_policy: policy })('', URL, 'Developer', {}), false);
  }
  assert.deepEqual(buildWorkplacePolicy(keep)('', 'Developer'), { eligible: true, reason: 'location_unknown_kept' });
  assert.equal(buildWorkplacePolicy(keep)('', 'Developer (Remote)').eligible, true);
  assert.equal(buildLocationFilter({ workplace_policy: keep, block: ['India'], strict: true })('', URL, 'Developer', {}), true, 'the flag wins over strict');
});

test('the flag admits nothing that names a place outside the policy', () => {
  const policy = buildWorkplacePolicy(keep);
  assert.equal(policy('Austin, TX', 'Developer').eligible, false);
  assert.equal(policy('Remote', 'Developer').eligible, false);
  assert.equal(policy('', 'Developer', { description: 'Must be located in Germany.' }).eligible, false);
  assert.throws(() => buildWorkplacePolicy({ ...base, unknown_location: 'yes' }), /must be keep or reject/);
});

test('prune keeps the tagged row, and drops it once the flag is off', () => {
  const rest = ' | Fixture Now | Platform Developer | note: location unknown';
  const at = policy => buildPolicy({ locationFilter: buildLocationFilter({ workplace_policy: policy, block: ['India'], strict: true }), today: '2026-12-20' })(URL, rest);
  assert.equal(at(keep), null);
  assert.equal(at(base).reason, 'outside location policy (no location)');
});

test('a kept row stops one point under strong; a known location lifts it', () => {
  const profile = { target_roles: { primary: ['Platform Developer'] }, scoring: { hats: true, segments: [{ name: 'Home', match: 'san francisco' }, { name: 'Away', pool: 0.6, gate: true }] } };
  const facts = new Map([[URL, { url: URL, ok: '1', hats: 'designer,developer,ai_advocate', remote: '' }]]);
  const row = { u: URL, c: 'Fixture Now', t: 'Platform Developer', lane: 'core', age: 1, l: '', seg: 'Away' };
  const score = (r, keepUnknownLocation) => buildScorer({ profile, rows: [r], facts, keepUnknownLocation })(r);
  const kept = score(row, true);
  assert.equal(kept.score, 41);
  assert.equal(kept.band, 'ordinary');
  assert.match(kept.signals.find(s => s.id === 'cap').why, /known location/);
  assert.equal(score(row, false).band, 'blocked', 'without the flag the catch-all still gates it');
  assert.equal(score({ ...row, l: 'San Francisco, CA', seg: 'Home' }, true).band, 'premier');
});

test('a blank location cell does not hand its place to the salary', () => {
  const [row] = parsePendingRows(`- [ ] ${URL} | Fixture Now | Platform Developer |  | $150K-$180K | note: location unknown\n`);
  assert.equal(row.location, '');
  assert.equal(row.title, 'Platform Developer');
});

test('a scan writes the kept row with its tag, and nothing without the flag', () => {
  const scan = flag => {
    const dir = mkdtempSync(join(tmpdir(), 'scan-unknown-location-'));
    try {
      mkdirSync(join(dir, 'data'));
      writeFileSync(join(dir, 'data', 'pipeline.md'), '# Pipeline\n\n');
      writeFileSync(join(dir, 'portals.yml'), `title_filter:
  positive: ["Developer"]
location_filter:
  strict: true
  block: ["India"]
  workplace_policy:
    onsite_locations: ["San Francisco"]
    remote_countries: ["United States"]
${flag ? '    unknown_location: keep\n' : ''}tracked_companies:
  - name: Fixture Now
    careers_url: https://careers.example.com/jobs
    parser:
      command: node
      script: tests/fixtures/locationless-board.mjs
`);
      execFileSync(NODE, [join(ROOT, 'scan.mjs')], { cwd: dir, env: { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml') }, stdio: 'pipe' });
      return readFileSync(join(dir, 'data', 'pipeline.md'), 'utf-8').split('\n').filter(l => l.startsWith('- [ ]'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const kept = scan(true);
  assert.equal(kept.length, 1);
  assert.match(kept[0], /platform-developer \| Fixture Now \| Platform Developer .*\| note: location unknown$/);
  assert.deepEqual(scan(false), []);
});
