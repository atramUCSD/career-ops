// workplace_policy.remote: deny keeps a job only when it is at a listed place.
// A US-remote role LinkedIn listed under Oakland used to pass as a Bay Area job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { buildLocationFilter } from '../scan.mjs';

const policy = (extra) => ({ workplace_policy: { onsite_states: ['California'], onsite_locations: ['San Francisco', 'Oakland', 'Bay Area'], remote_countries: ['United States'], remote_regions: ['Remote', 'North America'], ...extra } });
const deny = buildLocationFilter(policy({ remote: 'deny' }));
const pass = (filter, location, description = '', offer = {}) => filter(location, 'https://x.test/1', 'Firmware Engineer', { description, ...offer });
const US_REMOTE = 'This is a remote position open to candidates residing in the US except the San Francisco Bay Area. Teams work on-site, in a hybrid model, or fully remotely.';

test('deny: the description saying the job is remote beats the city it is listed in', () => {
  assert.equal(pass(deny, 'Oakland, CA', US_REMOTE), false);
  assert.equal(pass(deny, 'San Francisco, CA (Hybrid)', 'This role is fully remote.'), false);
});

test('deny: hybrid and onsite jobs at a listed place stay', () => {
  assert.equal(pass(deny, 'San Francisco, CA (Hybrid)', 'Three days a week in the office. Some people work fully remotely.'), true);
  assert.equal(pass(deny, 'Oakland, CA', 'Onsite five days a week.'), true);
  assert.equal(pass(deny, 'Oakland, CA', 'You will run our hybrid cloud and support remote sites.'), true);
  assert.equal(pass(deny, 'Oakland, CA'), true);
  assert.equal(pass(deny, 'Remote; San Francisco, CA'), true, 'a listed city beside the remote label');
});

test('deny: a remote label needs the description to place the role', () => {
  assert.equal(pass(deny, 'Remote - US'), false);
  assert.equal(pass(deny, 'United States', '', { isRemote: true }), false);
  assert.equal(pass(deny, 'Remote', 'The role is based in San Francisco.'), true);
  assert.equal(pass(deny, 'Remote', 'Onsite in Oakland three days a week.'), true);
  assert.equal(pass(deny, 'Remote', 'Acme, based in San Francisco, builds hybrid cloud in Oakland data centers.'), false, 'the company, not the job');
  assert.equal(pass(deny, 'Remote', 'The role is based in Austin.'), false);
});

test('deny: a row with no location still follows unknown_location, unless the description places it', () => {
  const keep = buildLocationFilter(policy({ remote: 'deny', unknown_location: 'keep' }));
  assert.equal(pass(deny, ''), false);
  assert.equal(pass(deny, '', 'The role is based in Oakland.'), true);
  assert.equal(pass(keep, ''), true);
  assert.equal(pass(keep, '', US_REMOTE), false);
});

test('watch, the default, changes nothing, and any other value is an error', () => {
  for (const filter of [buildLocationFilter(policy()), buildLocationFilter(policy({ remote: 'watch' }))]) {
    assert.equal(pass(filter, 'Oakland, CA', US_REMOTE), true);
    assert.equal(pass(filter, 'Remote - US'), true);
  }
  assert.throws(() => buildLocationFilter(policy({ remote: 'no' })), /remote must be watch or deny/);
});

test('prune --location reads the description already cached for a row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remote-deny-'));
  try {
    const rows = [['https://www.linkedin.com/jobs/view/1', US_REMOTE], ['https://www.linkedin.com/jobs/view/2', 'Hybrid, three days in the office.'], ['https://www.linkedin.com/jobs/view/3', ''],
      // A visa line the scan-time description rules reject; prune must not start applying them.
      ['https://www.linkedin.com/jobs/view/4', 'Onsite in Oakland. Applicants must be located in Canada only.']];
    mkdirSync(join(dir, 'data', 'jd-cache'), { recursive: true });
    for (const [url, text] of rows) if (text) writeFileSync(join(dir, 'data', 'jd-cache', `${createHash('sha1').update(url).digest('hex')}.txt`), text);
    writeFileSync(join(dir, 'data', 'pipeline.md'), `# Pipeline\n\n## Pending\n\n${rows.map(([u], i) => `- [ ] ${u} | Fixture ${i} | Firmware Engineer | Oakland, CA`).join('\n')}\n\n## Processed\n`);
    for (const remote of ['watch', 'deny']) {
      writeFileSync(join(dir, 'portals.yml'), JSON.stringify({ location_filter: policy({ remote }) }));
      const out = execFileSync(NODE, [join(ROOT, 'prune-pipeline.mjs'), '--location', '--dry-run'], { cwd: dir, env: { ...process.env, CAREER_OPS_ROOT: dir }, encoding: 'utf-8' });
      assert.deepEqual(out.match(/jobs\/view\/\d/g) ?? [], remote === 'deny' ? ['jobs/view/1'] : [], remote);
    }
    assert.match(readFileSync(join(dir, 'data', 'pipeline.md'), 'utf-8'), /view\/1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
