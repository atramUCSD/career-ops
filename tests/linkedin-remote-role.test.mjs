// LinkedIn posts one remote job once per city, so a US-remote role arrived as
// "Oakland, CA" and scored as a Bay Area job. When the description says the
// position is remote, that wins over the city, from the read to the page model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { isRemoteRole } from '../providers/_country.mjs';

test('only a statement about the position counts as remote', () => {
  for (const yes of [
    'This is a remote position open to candidates residing in the US.',
    'This role is fully remote.', 'The position is 100% remote', 'This is a\n remote role',
  ]) assert.equal(isRemoteRole(yes), true, yes);
  for (const no of [
    'whether they are working on-site, in a hybrid model, or fully remotely',
    'This is a remote-friendly team', 'This role is remote or hybrid', 'This role is remote two days a week', 'The role is remote up to 40%', 'This role is not remote',
    'We support remote work where it fits', 'This is a hybrid role', '',
  ]) assert.equal(isRemoteRole(no), false, no);
});

test('a remote LinkedIn copy leaves the Bay Area segment, a hybrid one and an employer row stay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linkedin-remote-'));
  try {
    const rows = [
      ['https://www.linkedin.com/jobs/view/1', 'This is a remote position open to candidates residing in the US.'],
      ['https://www.linkedin.com/jobs/view/2', 'This is a hybrid role. Some people work fully remotely.'],
      ['https://jobs.example.com/3', 'This is a remote position.'],
    ];
    mkdirSync(join(dir, 'data', 'jd-cache'), { recursive: true });
    mkdirSync(join(dir, 'config'));
    for (const [url, text] of rows) writeFileSync(join(dir, 'data', 'jd-cache', `${createHash('sha1').update(url).digest('hex')}.txt`), `${text} ${'Build firmware in C. '.repeat(40)}`);
    writeFileSync(join(dir, 'data', 'pipeline.md'), `# Pipeline\n\n${rows.map(([u], i) => `- [ ] ${u} | Fixture ${i} | Firmware Engineer | Oakland, CA`).join('\n')}\n`);
    writeFileSync(join(dir, 'portals.yml'), 'title_filter:\n  positive: ["Firmware"]\n');
    writeFileSync(join(dir, 'config', 'profile.yml'), 'scoring:\n  segments:\n    - { name: Home, match: oakland }\n    - { name: Remote, match: remote, pool: 0.9 }\n    - { name: Away, pool: 0.6 }\n');
    const env = { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml') };
    execFileSync(NODE, [join(ROOT, 'enrich-jd.mjs'), '--reparse'], { cwd: dir, env, stdio: 'pipe' });
    const script = `const { buildModel } = await import(${JSON.stringify(new URL('../build-artifact.mjs', import.meta.url).href)}); const m = await buildModel({ root: ${JSON.stringify(dir)} }); console.log('MODEL' + JSON.stringify(m.rows.map(r => [r.u, r.l, r.seg])));`;
    const out = execFileSync(NODE, ['--input-type=module', '-e', script], { cwd: dir, env, encoding: 'utf-8' });
    const seg = Object.fromEntries(JSON.parse(/MODEL(.*)/.exec(out)[1]).map(([u, l, s]) => [u, `${s}: ${l}`]));
    assert.deepEqual(rows.map(([u]) => seg[u]), ['Remote: Remote - US', 'Home: Oakland, CA', 'Home: Oakland, CA']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
