import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from './helpers.mjs';
import { fitLinkedinAge, linkedinAgeFromHistory, linkedinIdOf, LINKEDIN_STALE_DAYS } from '../lib/linkedin-age.mjs';
import { buildScorer } from '../callback-score.mjs';
import linkedin from '../providers/linkedin.mjs';

const url = id => `https://www.linkedin.com/jobs/view/${id}`;
const dayOf = n => new Date(Date.UTC(2026, 9, 1 + n)).toISOString().slice(0, 10);
const BASE = 4_470_000_000, RATE = 400_000;
// Forty days of scans: each meets that day's newest id and one long-reposted one.
const sightings = Array.from({ length: 40 }, (_, n) => [
  { url: url(BASE + RATE * n), day: dayOf(n) },
  { url: url(4_300_000_000 + n), day: dayOf(n) },
]).flat();
const today = dayOf(39);
const newest = BASE + RATE * 39;

test('the fit follows the newest id of each day, not the reposts seen with it', () => {
  const age = fitLinkedinAge(sightings, today);
  assert.equal(age(url(newest)), 0);
  assert.equal(age(url(newest - RATE * 10)), 10);
  assert.equal(age(url(newest - RATE * 200)), 200, 'extrapolates below the first id seen');
  assert.equal(age(url(newest + RATE * 3)), 0, 'an id past the newest is not from the future');
  assert.equal(age('https://careers.example.com/jobs/1'), null);
  assert.equal(linkedinIdOf('https://linkedin.com.evil.example/jobs/view/4503347283'), null);
});

test('under 20 pairs the measured daily rate stands in', () => {
  const age = fitLinkedinAge(sightings.slice(0, 10), dayOf(4));
  assert.equal(age(url(BASE + RATE * 4)), 0);
  assert.equal(age(url(BASE + RATE * 4 - 3_900_000)), 10);
  assert.equal(fitLinkedinAge([], '2026-12-20')(url(4_504_500_000)), 0);
});

test('the stale cutoff is 45 days, and the scorer counts from the id', () => {
  const age = fitLinkedinAge(sightings, today);
  assert.equal(LINKEDIN_STALE_DAYS, 45);
  assert.equal(age(url(newest - RATE * 45)) > LINKEDIN_STALE_DAYS, false);
  assert.equal(age(url(newest - RATE * 46)) > LINKEDIN_STALE_DAYS, true);

  const row = { c: 'Acme', t: 'Designer', lane: 'core', age: 1, l: '' };
  const fresh = u => buildScorer({ rows: [] })({ ...row, u }).signals.find(s => s.id === 'fresh');
  assert.equal(fresh(url(4_300_000_000)).mult, 0.6);
  assert.match(fresh(url(4_300_000_000)).why, /by LinkedIn id$/);
  assert.equal(fresh('https://careers.example.com/jobs/1'), undefined, 'a day-old employer row takes no cut');
});

test('the provider lists the original before its repost and notes a stale id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linkedin-age-'));
  const root = process.env.CAREER_OPS_ROOT;
  try {
    mkdirSync(join(dir, 'data'));
    const now = Date.now(), at = n => new Date(now - (39 - n) * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(join(dir, 'data', 'scan-history.tsv'), ['url\tfirst_seen\tportal\ttitle\tcompany\tstatus',
      ...Array.from({ length: 40 }, (_, n) => `${url(BASE + RATE * n)}\t${at(n)}\tx\tDesigner\tAcme\tadded`), ''].join('\n'));
    process.env.CAREER_OPS_ROOT = dir;
    assert.equal(linkedinAgeFromHistory(join(dir, 'data', 'absent.tsv'), '2026-12-20')(url(4_504_500_000)), 0);
    const card = id => `<li><div class="base-card" data-entity-urn="urn:li:jobPosting:${id}"><h3 class="base-search-card__title">Designer</h3><h4 class="base-search-card__subtitle">Acme</h4><span class="job-search-card__location">San Jose, CA</span></div></li>`;
    let page = 0;
    const jobs = await linkedin.fetch({ provider: 'linkedin', keywords: ['designer'] }, {
      fetchText: async () => (page++ === 0 ? card(newest) + card(4_300_000_000) : ''), sleep: async () => {},
    });
    assert.deepEqual(jobs.map(j => j.url), [url(4_300_000_000), url(newest)]);
    assert.match(jobs[0].note, /^stale LinkedIn id, about \d+ days old$/);
    assert.equal(jobs[1].note, undefined);
  } finally {
    if (root === undefined) delete process.env.CAREER_OPS_ROOT; else process.env.CAREER_OPS_ROOT = root;
    rmSync(dir, { recursive: true, force: true });
  }
});
