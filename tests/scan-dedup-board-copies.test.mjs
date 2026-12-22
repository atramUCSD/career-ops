// With location in the company+role key, LinkedIn's two ids for one Cisco req
// (San Jose and San Francisco) were two pipeline rows. A copy on a multi-employer
// board is now matched without its location, but recorded with it, so it does
// not hold back the employer's own posting in another city.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { collectSeenCompanyRoles, companyRoleDedupKey, dedupLocationOf, loadAggregatorDomains, matchesSeenCompanyRole, requisitionIdsForDedup } from '../scan.mjs';

const ROLE = 'Product Designer, Wireless Networking';
const LI = id => `https://www.linkedin.com/jobs/view/${id}`;
const EMPLOYER = n => `https://careers.example.com/jobs/${n}`;

/** Would a posting be dropped as a copy of the one already in scan-history? */
function isDuplicate(seenUrl, seenLocation, url, location) {
  const requisitions = new Map(), locatedRequisitions = new Map();
  const seen = collectSeenCompanyRoles({
    scanHistoryText: `url\tfirst_seen\tportal\ttitle\tcompany\tstatus\tlocation\n${seenUrl}\t2026-12-19\tx\t${ROLE}\tCisco\tadded\t${seenLocation}\n`,
  }, {}, undefined, { includeLocation: true, requisitionsByBase: requisitions, locatedRequisitionsByBase: locatedRequisitions });
  return matchesSeenCompanyRole({
    key: companyRoleDedupKey('Cisco', ROLE, undefined, dedupLocationOf(url, location)),
    baseKey: companyRoleDedupKey('Cisco', ROLE), seen, requisitions, locatedRequisitions,
  }, requisitionIdsForDedup({ url, text: ROLE }));
}

test('a board copy matches the role in any city; an employer posting elsewhere is not its copy', () => {
  assert.equal(isDuplicate(LI(4503347283), 'San Jose, CA', LI(4503335773), 'San Francisco, CA'), true, 'LinkedIn against LinkedIn');
  assert.equal(isDuplicate(LI(4503347283), 'San Jose, CA', EMPLOYER(1), 'San Francisco, CA'), false, 'LinkedIn seen first, employer in another city');
  assert.equal(isDuplicate(LI(4503347283), 'San Jose, CA', EMPLOYER(1), 'San Jose, CA'), true, 'LinkedIn seen first, employer in the same city');
  assert.equal(isDuplicate(EMPLOYER(1), 'San Jose, CA', LI(4503335773), 'San Francisco, CA'), true, 'employer seen first');
  assert.equal(isDuplicate(EMPLOYER(1), 'San Jose, CA', 'https://www.biospace.com/job/1/x', 'Bay Area'), true, 'biospace.com is a listed reposter');
  assert.ok(loadAggregatorDomains().has('biospace.com'));
});

test('two employer URLs in different cities never merge', () => {
  assert.equal(isDuplicate(EMPLOYER(1), 'San Jose, CA', EMPLOYER(2), 'San Francisco, CA'), false);
  assert.equal(isDuplicate(EMPLOYER(1), 'San Jose, CA', EMPLOYER(2), 'San Jose, CA'), true, 'same city still dedups');
});

test('a row prune moved out does not hold back a later req; an evaluated or open one does', () => {
  const seenWith = row => {
    const requisitions = new Map(), locatedRequisitions = new Map();
    const seen = collectSeenCompanyRoles({ pipelineText: `## Pending\n\n## Processed\n\n${row}\n` }, {}, undefined,
      { includeLocation: true, requisitionsByBase: requisitions, locatedRequisitionsByBase: locatedRequisitions });
    const key = companyRoleDedupKey('Cisco', ROLE);
    return matchesSeenCompanyRole({ key, baseKey: key, seen, requisitions, locatedRequisitions }, []);
  };
  for (const url of [LI(4503347283), EMPLOYER(1)]) {
    const row = `${url} | Cisco | ${ROLE} | Austin, TX`;
    for (const reason of ['aged out (found 2026-11-11, 39 days > 14)', 'outside location policy (Austin, TX)', 'stale (posted 2026-10-01, 80 days old > 45)']) {
      assert.equal(seenWith(`- [x] ${row} — ${reason}`), false, reason);
    }
    assert.equal(seenWith(`- [x] ${row}`), true, 'evaluated');
    assert.equal(seenWith(`- [ ] ${row}`), true, 'open');
  }
});

test('a scan keeps one LinkedIn Cisco row, the Cisco employer row elsewhere, and both Acme rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scan-board-copies-'));
  try {
    mkdirSync(join(dir, 'data'));
    writeFileSync(join(dir, 'data', 'pipeline.md'), '# Pipeline\n\n');
    writeFileSync(join(dir, 'portals.yml'), `title_filter:
  positive: ["Product Designer"]
scan_history:
  dedup_include_location: true
tracked_companies:
  - name: Fixture
    aggregator: true
    careers_url: https://careers.example.com/jobs
    parser:
      command: node
      script: tests/fixtures/board-copies-board.mjs
`);
    execFileSync(NODE, [join(ROOT, 'scan.mjs')], { cwd: dir, env: { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml') }, stdio: 'pipe' });
    const rows = readFileSync(join(dir, 'data', 'pipeline.md'), 'utf-8').split('\n').filter(l => l.startsWith('- [ ]'));
    assert.equal(rows.filter(l => l.includes('| Cisco |') && l.includes('linkedin.com')).length, 1);
    assert.equal(rows.filter(l => l.includes('| Cisco |') && l.includes('careers.example.com')).length, 1);
    assert.equal(rows.filter(l => l.includes('| Acme |')).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
