// tests/prune-pipeline.test.mjs — pruning dead and stale entries out of the
// pending pipeline.
//
// The property that matters most here is the one that is easy to get wrong: a
// pruned line must still expose its URL to scan.mjs's dedup regex. The mode docs
// used to suggest a struck-through `~~url~~` form, which hides the URL from
// `- [x] (https?://\S+)` — the posting would then look brand new to the next
// scan and be re-added days after it was confirmed dead.
import { pass, fail } from './helpers.mjs';
import { planPrune } from '../prune-pipeline.mjs';
import { loadSeenUrls, collectSeenUrls, isOfferSeen, normalizeUrlForDedup } from '../scan.mjs';

console.log('\nprune-pipeline — keeping the pending list applicable');

const DEAD = 'https://job-boards.greenhouse.io/axon/jobs/5414654003';
const LIVE = 'https://job-boards.greenhouse.io/axon/jobs/7826098003';

const pipeline = (extra = '') => `# Pipeline — Pending URLs

## Pending

- [ ] ${DEAD} | Axon | Data Solutions Engineer II | Scottsdale | posted: 2022-11-18
- [ ] ${LIVE} | Axon | Solutions Architect | New York | posted: 2026-08-04
${extra}
## Processed

- [x] https://example.com/old | Done
`;

const dead = new Map([[DEAD, { removed: '2026-08-20', evidence: 'greenhouse_api_gone' }]]);
const today = '2026-08-21';

// ── expired ──────────────────────────────────────────────────────────────────

const out = planPrune(pipeline(), dead, { today });
out.moved.length === 1 && out.moved[0].kind === 'expired' && out.pending === 1
  ? pass('a URL in the expired log is moved out of Pending')
  : fail(`expected 1 expired move, got ${JSON.stringify(out.moved)}`);

out.text.includes(`- [x] ${DEAD}`) && out.text.includes('expired (confirmed 2026-08-20, greenhouse_api_gone)')
  ? pass('the moved line carries the confirmation date and the evidence code')
  : fail('moved line is missing the reason');

// The regression this file exists for.
[...out.text.matchAll(/- \[[ x]\] (https?:\/\/\S+)/g)].some((m) => m[1] === DEAD)
  ? pass("the moved URL still matches scan.mjs's dedup regex (no strikethrough)")
  : fail('pruned URL is invisible to dedup — the next scan will re-add it');

out.text.includes(`- [ ] ${LIVE}`)
  ? pass('a live entry is left in Pending')
  : fail('a live entry was pruned');

// Idempotent: the second run has nothing left to move.
planPrune(out.text, dead, { today }).moved.length === 0
  ? pass('re-running finds nothing to move')
  : fail('prune is not idempotent');

// Tracking params differ between the pipeline line and the log; dedup
// normalization must still match them.
planPrune(
  pipeline(),
  new Map([[`${DEAD}?gh_src=abc`, { removed: '2026-08-20', evidence: '' }]]),
  { today }
).moved.length === 1
  ? pass('log and pipeline URLs match after dedup normalization')
  : fail('a tracking param defeated the match');

// ── stale ────────────────────────────────────────────────────────────────────

planPrune(pipeline(), new Map(), { today }).moved.length === 0
  ? pass('without --stale, an old-but-live posting is left alone')
  : fail('stale pruning ran without being asked for');

const staled = planPrune(pipeline(), new Map(), { today, staleDays: 60 });
staled.moved.length === 1 && staled.moved[0].url === DEAD && staled.moved[0].kind === 'stale'
  ? pass('--stale moves a posting older than the threshold')
  : fail(`stale prune wrong — ${JSON.stringify(staled.moved)}`);

staled.text.includes('stale (posted 2022-11-18,')
  ? pass('the stale line records the posted date and the threshold')
  : fail('stale reason missing');

// A line with no posted: date is a judgement we cannot make — leave it.
planPrune(
  `# P\n\n## Pending\n\n- [ ] https://example.com/1 | Acme | Engineer\n`,
  new Map(),
  { today, staleDays: 1 }
).moved.length === 0
  ? pass('an entry with no posted: date is never pruned as stale')
  : fail('pruned an entry with no posting date');

// ── file shape ───────────────────────────────────────────────────────────────

const noProcessed = planPrune(`# P\n\n## Pending\n\n- [ ] ${DEAD} | Axon\n`, dead, { today });
noProcessed.text.includes('## Processed') && noProcessed.text.includes(`- [x] ${DEAD}`)
  ? pass('a Processed section is created when the file has none')
  : fail('no Processed section was created');

planPrune('# P\n\nno sections here\n', dead, { today }).moved.length === 0
  ? pass('a file with no Pending section is left untouched')
  : fail('touched a file with no Pending section');

// ── the memory feedback loop ─────────────────────────────────────────────────
//
// scan.mjs must treat the expired log as a permanent skip list. Otherwise
// pruning a dead posting out of pipeline.md removes the only thing stopping the
// next scan from re-adding it.
// Asserted through the collector rather than the file reader: collectSeenUrls
// takes every source as text (#2382), so the expired log is checked the same
// way the scanner consumes it, and loadSeenUrls is only asked whether it still
// supplies that source at all.
// Checked through isOfferSeen, the scanner's own lookup: the log's key has to be
// the one it asks for, which for these boards is not the normalized URL.
const DEAD_ELSEWHERE = ['https://www.linkedin.com/jobs/view/4503347283', 'https://jobs.smartrecruiters.com/Acme/744000012345678-sre'];
const seededSeen = collectSeenUrls({
  expiredLogText: [DEAD, ...DEAD_ELSEWHERE].map((u) => `| 2026-08-01 | Axon | SRE | 2026-07-01 | greenhouse | http 410 | ${u} |`).join('\n') + '\n',
}).seen;
[DEAD, ...DEAD_ELSEWHERE].every((url) => isOfferSeen({ url }, seededSeen))
  ? pass('collectSeenUrls seeds dedup from the expired log, under the key the scanner looks up')
  : fail(`the expired log does not seed dedup — pruned dead URLs will come back: ${[DEAD, ...DEAD_ELSEWHERE].filter((url) => !isOfferSeen({ url }, seededSeen)).join(', ')}`);

String(loadSeenUrls).includes('expiredLogText')
  ? pass('loadSeenUrls reads the expired log into that source')
  : fail('loadSeenUrls does not read the expired log — pruned dead URLs will come back');

normalizeUrlForDedup(`${DEAD}?gh_src=x`) === normalizeUrlForDedup(DEAD)
  ? pass('dedup normalization is shared between the log, the pipeline and the scanner')
  : fail('normalization mismatch between prune and scan');

// Scan runs append their own `## Targeted-company run — <date>` sections of
// `- [ ]` lines. Those are pending work too; only Processed is off limits.
const extraSection = planPrune(
  `# P\n\n## Pending\n\n- [ ] ${LIVE} | Axon\n\n## Targeted-company run — 2026-08-17\n\n- [ ] ${DEAD} | Axon\n\n## Processed\n\n- [x] https://example.com/old | Done\n`,
  dead,
  { today }
);
extraSection.moved.length === 1 && extraSection.pending === 1
  ? pass('entries in a later scan-run section are pruned too')
  : fail(`later-section entry was missed — ${JSON.stringify(extraSection.moved)}`);

extraSection.text.indexOf(`- [x] ${DEAD}`) > extraSection.text.indexOf('## Processed')
  ? pass('the moved entry lands under Processed, not in place')
  : fail('moved entry was not placed under Processed');

// ── location, aged, shortlist ────────────────────────────────────────────────

{
  const { buildPolicy } = await import('../prune-pipeline.mjs');
  const { buildLocationFilter } = await import('../scan.mjs');
  const locationFilter = buildLocationFilter({ allow: ['New York'], strict: true });
  const firstSeen = new Map([[normalizeUrlForDedup(LIVE), '2026-08-01'], [normalizeUrlForDedup(DEAD), '2026-08-20']]);
  const located = planPrune(pipeline(), new Map(), { today, policy: buildPolicy({ locationFilter, today }) });
  located.moved.length === 1 && located.moved[0].url === DEAD && located.moved[0].kind === 'location'
    && located.text.includes('outside location policy (Scottsdale)')
    ? pass('--location moves a row the current location_filter rejects, reading the location cell')
    : fail(`location prune wrong — ${JSON.stringify(located.moved)}`);

  const aged = planPrune(pipeline(), new Map(), { today, policy: buildPolicy({ firstSeen, maxAgeDays: 14, today }) });
  aged.moved.length === 1 && aged.moved[0].url === LIVE && aged.text.includes('aged out (found 2026-08-01, 20 days > 14)')
    ? pass('--max-age moves a row first seen longer ago than the limit, and only that row')
    : fail(`aged prune wrong — ${JSON.stringify(aged.moved)}`);

  const keep = new Set([normalizeUrlForDedup(LIVE), normalizeUrlForDedup(DEAD)]);
  const kept = planPrune(pipeline(), dead, { today, keep, staleDays: 60, policy: buildPolicy({ locationFilter, firstSeen, maxAgeDays: 1, today }) });
  kept.moved.length === 1 && kept.moved[0].kind === 'expired'
    ? pass('a shortlisted row survives stale, location and aged; expired still moves it')
    : fail(`shortlist exemption wrong — ${JSON.stringify(kept.moved)}`);
}

// ── aged-out date: a re-listed URL ages from when it was added ──
{
  const { firstSeenIndex, parseShortlist } = await import('../prune-pipeline.mjs');
  const URL = 'https://amat.wd1.myworkdayjobs.com/External/job/X_R1';
  const row = (day, status) => [URL, day, 'workday', 't', 'c', status].join('\t');
  const index = firstSeenIndex();
  for (const line of [row('2026-12-12', 'skipped_age'), row('2026-12-14', 'added'), row('2026-10-27', 'skipped_title')]) index.add(line);
  const found = index.result().get(normalizeUrlForDedup(URL));
  if (found === '2026-12-14') pass('a URL first skipped under another title ages from its added row');
  else fail(`a re-listed URL aged from ${found}, expected 2026-12-14`);

  const only = firstSeenIndex();
  only.add(row('2026-10-27', 'skipped_title'));
  if (only.result().get(normalizeUrlForDedup(URL)) === '2026-10-27') pass('a URL with only observed rows keeps its earliest date');
  else fail('a URL with only observed rows lost its date');

  const ok = parseShortlist(JSON.stringify({ shortlist: [{ url: LIVE }] }));
  if (parseShortlist(null)?.size === 0 && ok?.has(normalizeUrlForDedup(LIVE)) && parseShortlist('{"shortlist": [') === null) {
    pass('a missing ui-state is an empty shortlist, a corrupt one is unknown (null)');
  } else fail('parseShortlist does not tell a missing ui-state from a corrupt one');
}

// ── integrity: a prune moves rows, it never loses one ──
{
  const { buildPolicy } = await import('../prune-pipeline.mjs');
  const today = '2026-12-15';
  const extra = Array.from({ length: 6 }, (_, i) => `- [ ] https://x.test/r${i} | Co${i} | Role ${i} | Remote | posted: 2026-${i % 2 ? '08' : '12'}-01`).join('\n') + '\n';
  const text = pipeline(extra);
  const urls = [...text.matchAll(/https:\/\/\S+/g)].map((m) => m[0]);
  const firstSeen = new Map(urls.map((u, i) => [normalizeUrlForDedup(u), i % 3 ? '2026-12-10' : '2026-10-01']));
  const plan = planPrune(text, dead, { today, staleDays: 45, policy: buildPolicy({ firstSeen, maxAgeDays: 14, today }) });
  const before = (text.match(/^- \[ \]/gm) || []).length;
  const after = (plan.text.match(/^- \[ \]/gm) || []).length;
  const allThere = urls.every((u) => plan.text.includes(u));
  before === after + plan.moved.length && plan.pending === after && allThere && plan.moved.length > 0
    ? pass('every pruned row moves to Processed with its URL: pending before = pending after + moved')
    : fail(`prune lost rows: before ${before}, after ${after}, moved ${plan.moved.length}, all URLs kept ${allThere}`);
}

// ── a pruned-log that cannot be written does not fail the prune ──
{
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'prune-log-'));
  try {
    mkdirSync(join(root, 'data'));
    const URL = 'https://x.test/old-row';
    writeFileSync(join(root, 'data', 'pipeline.md'), `## Pending\n\n- [ ] ${URL} | Acme | Designer | Remote\n\n## Processed\n`);
    writeFileSync(join(root, 'data', 'scan-history.tsv'), `url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n${URL}\t2020-01-01\tx\tDesigner\tAcme\tadded\n`);
    mkdirSync(join(root, 'data', 'pruned-log.tsv'));
    const r = spawnSync(process.execPath, [join(process.cwd(), 'prune-pipeline.mjs'), '--max-age', '14', '--quiet'], {
      cwd: root, encoding: 'utf-8', env: { ...process.env, CAREER_OPS_ROOT: root, CAREER_OPS_PIPELINE: '' },
    });
    const after = readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8');
    r.status === 0 && /- \[x\] https:\/\/x\.test\/old-row .*aged out/.test(after) && /pruned-log not written/.test(r.stderr)
      ? pass('a pruned-log append failure is reported, and the prune that already moved rows still exits 0')
      : fail(`log failure: exit ${r.status}, stderr ${r.stderr.trim().slice(0, 200)}, pipeline ${after.slice(0, 200)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── strong matches never age out ──
{
  const { buildPolicy, readFitTargets, rowFit, shieldedUrls } = await import('../prune-pipeline.mjs');
  const { fitTargetsFromProfile } = await import('../lib/inbox-rank.mjs');
  const targets = fitTargetsFromProfile({});
  const today = '2026-12-15';
  const STRONG = 'https://x.test/strong';
  const WEAK = 'https://x.test/weak';
  const STRONG_BAND = 'https://x.test/strong-band';
  const LABEL_AS_ROLE = 'https://x.test/role-cell';
  const text = [
    '## Pending', '',
    `- [ ] ${STRONG} | Acme | Designer | Remote | rank: 4.5/5 — title and pay`,
    `- [ ] ${WEAK} | Beta | Designer | Remote | rank: 1/5 — location only`,
    `- [ ] ${STRONG_BAND} | Epsilon | Designer | Remote | rank: 3/5 — title only`,
    `- [ ] ${LABEL_AS_ROLE} | Gamma | rank: 5/5 — not a label here | Remote`,
    '', '## Processed', '',
    '- [ ] https://x.test/processed | Delta | Designer | Remote | rank: 5/5 — done',
    '',
  ].join('\n');
  const old = new Map([STRONG, WEAK, STRONG_BAND, LABEL_AS_ROLE].map((u) => [normalizeUrlForDedup(u), '2026-10-01']));
  const plan = planPrune(text, new Map(), { today, policy: buildPolicy({ firstSeen: old, maxAgeDays: 14, today, targets }) });
  const movedUrls = plan.moved.map((m) => m.url);
  movedUrls.includes(WEAK) && movedUrls.includes(STRONG_BAND) && !movedUrls.includes(STRONG)
    ? pass('a Premier row outlives the age-out; fit 3 and below still go')
    : fail(`shield wrong: moved ${movedUrls.join(', ')}`);
  const noTargets = planPrune(text, new Map(), { today, policy: buildPolicy({ firstSeen: old, maxAgeDays: 14, today }) });
  noTargets.moved.some((m) => m.url === STRONG)
    ? pass('without fit targets the age-out behaves as before')
    : fail('rows were shielded with no fit targets');
  rowFit(` | Gamma | rank: 5/5 — not a label here | Remote`, targets) !== 5
    ? pass('a rank: cell in the role position is the title, as the inbox reads it')
    : fail('rowFit read a role cell as a rank label');
  const shielded = shieldedUrls(text, targets);
  shielded.has(normalizeUrlForDedup(STRONG)) && shielded.size === 1
    ? pass('shieldedUrls lists only strong pending rows, never Processed ones')
    : fail(`shieldedUrls: ${[...shielded].join(', ')}`);

  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'prune-profile-'));
  const origErr = console.error;
  const errors = [];
  console.error = (m) => errors.push(m);
  try {
    const broken = join(dir, 'broken.yml');
    writeFileSync(broken, 'candidate: [unclosed\n');
    const missing = readFitTargets(join(dir, 'absent.yml'));
    const quietOnMissing = errors.length === 0;
    shieldedUrls(text, missing).size === 1 && quietOnMissing && readFitTargets(broken) === null && errors.length === 1
      ? pass('a missing profile is an empty one and keeps the shield; a broken one turns it off and says so')
      : fail(`profile states: missing ${JSON.stringify(missing)}, errors ${errors.join(' / ')}`);
  } finally {
    console.error = origErr;
    rmSync(dir, { recursive: true, force: true });
  }
}
