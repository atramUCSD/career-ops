// The scheduled run used to skip LinkedIn, so those rows kept a title-only
// score capped at 41. It now reads a few per run and stops when LinkedIn
// refuses one. fetch is a stub in the child process: nothing here reaches the
// network, and TEMP is the sandbox, so the back-off mark is not the machine's.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NODE, ROOT, rmSync } from './helpers.mjs';
import { jdCacheFile, seedJdCache } from '../lib/jd-cache.mjs';

const SANDBOX = mkdtempSync(join(tmpdir(), 'career-ops-enrich-linkedin-'));
after(() => rmSync(SANDBOX, { recursive: true, force: true }));

const li = (id) => `https://www.linkedin.com/jobs/view/${id}`;
const stub = join(SANDBOX, 'stub.mjs');
writeFileSync(stub, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(process.env.FETCH_LOG, url + '\\n');
  const refused = String(url).includes(process.env.REFUSE || 'none');
  return new Response(refused ? 'slow down' : '<p>' + 'Build React and TypeScript apps. '.repeat(30) + '</p>', { status: refused ? 429 : 200 });
};
`);

function setup(name, ids) {
  const root = join(SANDBOX, name);
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'data', 'pipeline.md'), `# Pipeline\n\n${ids.map((id) => `- [ ] ${li(id)} | Acme | Engineer | Oakland, CA`).join('\n')}\n`);
  return root;
}

function enrich(root, args, refuse = '') {
  const log = join(root, 'fetch.log');
  writeFileSync(log, '');
  const r = spawnSync(NODE, ['--import', pathToFileURL(stub).href, join(ROOT, 'enrich-jd.mjs'), ...args], {
    encoding: 'utf-8', timeout: 60_000, env: { ...process.env, CAREER_OPS_ROOT: root, TEMP: root, TMP: root, TMPDIR: root, FETCH_LOG: log, REFUSE: refuse },
  });
  assert.equal(r.status, 0, r.stderr);
  const facts = readFileSync(join(root, 'data', 'jd-facts.tsv'), 'utf-8').split('\n').slice(1).filter(Boolean).map((l) => l.split('\t').slice(0, 2).join(' '));
  return { read: readFileSync(log, 'utf-8').split('\n').filter(Boolean), facts, stderr: r.stderr };
}

test('the budget reads the newest postings and leaves the rest unrecorded for the next run', () => {
  const root = setup('budget', [4500000001, 4500000003, 4500000002]);
  const first = enrich(root, ['--linkedin', '2']);
  assert.deepEqual(first.read, [li(4500000003), li(4500000002)]);
  assert.deepEqual(first.facts, [`${li(4500000003)} 1`, `${li(4500000002)} 1`]);
  assert.deepEqual(enrich(root, ['--linkedin', '2']).read, [li(4500000001)]);
});

test('the first 429 ends the lane, records nothing against the posting, and holds the next run back', () => {
  const root = setup('refused', [4500000001, 4500000002]);
  const first = enrich(root, ['--linkedin', '40'], '4500000002');
  assert.deepEqual(first.read, [li(4500000002)], 'one request, and no browser retry');
  assert.deepEqual(first.facts, []);
  assert.match(first.stderr, /LinkedIn refused a read/);
  const second = enrich(root, ['--linkedin', '40']);
  assert.deepEqual(second.read, []);
  assert.match(second.stderr, /within the last 6 hours/);
});

test('scan seeds full descriptions only, and never replaces one already read', () => {
  const dir = join(SANDBOX, 'seed');
  const full = 'We build things. '.repeat(100).trim();
  const offers = [
    { url: 'https://x.test/full', description: full },
    { url: 'https://x.test/excerpt', description: `${full} and more…` },
    { url: 'https://x.test/short', description: 'Apply now.' },
    { url: 'https://x.test/none' },
    { url: 'local:jds/x.md', description: full },
  ];
  assert.equal(seedJdCache(offers, dir), 1);
  assert.equal(readFileSync(jdCacheFile('https://x.test/full', dir), 'utf-8'), full);
  assert.equal(existsSync(jdCacheFile('https://x.test/excerpt', dir)), false);
  assert.equal(seedJdCache([{ url: 'https://x.test/full', description: `${full} edited` }], dir), 0);
  assert.equal(readFileSync(jdCacheFile('https://x.test/full', dir), 'utf-8'), full);
});

test('a seeded posting is read from the cache with no request', () => {
  const root = setup('seeded', [4500000009]);
  seedJdCache([{ url: li(4500000009), description: 'Build React and TypeScript apps. '.repeat(40) }], join(root, 'data', 'jd-cache'));
  const r = enrich(root, ['--linkedin', '40']);
  assert.deepEqual(r.read, []);
  assert.deepEqual(r.facts, [`${li(4500000009)} 1`]);
});
