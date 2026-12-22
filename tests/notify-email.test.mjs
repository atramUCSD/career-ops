// tests/notify-email.test.mjs — the alert must diff, must stay quiet when
// nothing changed, and must never leak a credential into a preview file.
//
// Nothing here touches the network. sendRaw is exercised against a stub fetch.
import { pass, fail } from './helpers.mjs';
import {
  diffRows, subjectFor, encodeMime, htmlToText, toBase64Url, composeBody, composeRun, DEFAULTS,
  BAND_COLOR, loadConfig, weekStartOf, weekTop, cvSkillTerms, termPattern, weekSkills, unreadSources, composeFailure,
} from '../notify-email.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BANDS } from '../callback-score.mjs';
import { sendRaw, credentialsFrom, GmailSendError } from '../gmail-send.mjs';

console.log('\nnotify-email — scheduled Gmail alert');

const row = (o = {}) => ({
  u: 'https://x.test/1', c: 'Acme', t: 'Frontend Engineer', seg: 'San Diego',
  age: 3, cb: 78, cbBand: 'strong', ...o,
});

// ── diff ─────────────────────────────────────────────────────────────────────

const empty = { seen: [], strong: [], expired: 0, lastRun: null };
const a = row(), b = row({ u: 'https://x.test/2', cb: 61, cbBand: 'likely' });

diffRows([a, b], empty, { min_reply_odds: 0 }).fresh.length === 2
  ? pass('a first run reports every posting as new')
  : fail('first run did not report all rows');

diffRows([a, b], { ...empty, seen: [a.u, b.u] }, { min_reply_odds: 0 }).fresh.length === 0
  ? pass('an already-alerted posting is not sent twice')
  : fail('a posting was re-alerted');

diffRows([a, b], empty, { min_reply_odds: 70 }).fresh.length === 1
  ? pass('min_reply_odds filters the mail')
  : fail('threshold not applied');

// A row below the threshold must still be marked seen, or every run re-offers
// the same postings and the reader learns to ignore the mail.
diffRows([a, b], empty, { min_reply_odds: 70 }).nextSeen.length === 2
  ? pass('below-threshold rows are marked seen rather than re-offered daily')
  : fail('below-threshold rows were left unseen');

const up = diffRows([row({ cbBand: 'strong' })], { ...empty, seen: ['https://x.test/1'] }, {});
up.upgraded.length === 1 && up.fresh.length === 0
  ? pass('a known posting that reaches the strong band is reported as an upgrade')
  : fail('band upgrade not detected');

diffRows([row({ cbBand: 'strong' })], { ...empty, seen: ['https://x.test/1'], strong: ['https://x.test/1'] }, {}).upgraded.length === 0
  ? pass('an upgrade is announced once, not every run')
  : fail('upgrade repeated');

// ── subject ──────────────────────────────────────────────────────────────────

subjectFor({ fresh: [a, b], upgraded: [], retired: 2, date: '2026-08-21' })
  === 'career-ops — 2 new, 1 strong, 2 retired (2026-08-21)'
  ? pass('subject line carries the counts')
  : fail(`bad subject: ${subjectFor({ fresh: [a, b], upgraded: [], retired: 2, date: '2026-08-21' })}`);

subjectFor({ fresh: [], upgraded: [], retired: 0, date: '2026-08-21' }).includes('no change')
  ? pass('an empty diff still produces a legible subject')
  : fail('empty subject is wrong');

// ── MIME ─────────────────────────────────────────────────────────────────────

const mime = encodeMime({
  to: 'me@example.com', subject: 'career-ops — 1 new (2026-08-21)',
  html: '<p>hi</p>', attachment: { name: 'pipeline-artifact.html', content: '<title>x</title>' },
});

/^To: me@example\.com\r\n/.test(mime) && mime.includes('multipart/mixed; boundary="')
  ? pass('headers and multipart container are well formed')
  : fail('MIME headers are malformed');

const boundary = mime.match(/boundary="([^"]+)"/)[1];
mime.split(`--${boundary}`).length === 4 && mime.trimEnd().endsWith(`--${boundary}--`)
  ? pass('two parts and a closing boundary')
  : fail('part count or terminator is wrong');

mime.includes('Content-Disposition: attachment; filename="pipeline-artifact.html"')
  ? pass('the snapshot is attached by filename')
  : fail('attachment disposition missing');

const bare = encodeMime({ to: 'me@example.com', subject: 'x', html: '<p>hi &amp; bye</p>' });
const types = (m) => [...m.matchAll(/^Content-Type: ([\w/]+)/gm)].map((x) => x[1]).join();
types(bare) === 'multipart/alternative,text/plain,text/html'
  && types(mime) === 'multipart/mixed,multipart/alternative,text/plain,text/html,text/html'
  && bare.includes(Buffer.from('hi & bye\n').toString('base64')) && bare.trimEnd().endsWith('--careerops-x-a--')
  ? pass('every message carries plain text before HTML, and the attachment sits outside the pair')
  : fail(`MIME structure: ${types(bare)} / ${types(mime)}`);

DEFAULTS.attach_artifact === false
  ? pass('the snapshot is not attached unless the config asks for it')
  : fail('attach_artifact defaults to on');

// The body must survive a client that strips <style>, so it cannot rely on one.
const html = composeBody({
  fresh: [a], upgraded: [], cfg: DEFAULTS, date: '2026-08-21',
  model: { rows: [a, b], expired: { count: 4 } },
});
!/<style|<script|var\(--/.test(html) && html.includes('style="')
  ? pass('the mail body is inline-styled with no <style>, <script> or custom properties')
  : fail('the body relies on markup mail clients strip');

/not a fit score/.test(html.replace(/\s+/g, ' ')) && /Approved Greenhouse packets on Review are submitted from your PC; everything else you submit by hand\./.test(html.replace(/\s+/g, ' '))
  ? pass('the mail restates that odds are a prior and says which packets submit from the PC')
  : fail('framing text missing from the body');

// A company name is scraped third-party text and reaches an HTML email body.
composeBody({
  fresh: [row({ c: 'Beta <script>alert(1)</script>' })], upgraded: [], cfg: DEFAULTS,
  date: '2026-08-21', model: { rows: [], expired: { count: 0 } },
}).includes('Beta &lt;script&gt;')
  ? pass('scraped text is escaped in the mail body')
  : fail('a company name went into the body unescaped');

{
  const text = htmlToText(composeBody({
    fresh: [row({ u: 'https://x.test/1?a=1&b=2', c: 'R&D <b>Co</b>' })], upgraded: [], cfg: { ...DEFAULTS, max_rows: 1 },
    date: '2026-08-21', model: { rows: [], expired: { count: 0 } },
  }));
  text.includes('78 | R&D <b>Co</b> (https://x.test/1?a=1&b=2) · Frontend Engineer | San Diego · 3d\n')
    && !/style=|<\/|&amp;|&nbsp;|\n{3}/.test(text.replace('<b>Co</b>', ''))
    ? pass('the plain-text part keeps each row on one line with its link, unescaped')
    : fail(`plain text: ${JSON.stringify(text.slice(0, 400))}`);
}

// App links are opt-in: a profile layer mailed to someone without this
// machine's dashboard must get no localhost links.
const appBody = (cfg, due = []) => composeBody({
  fresh: [a], upgraded: [], cfg: { ...DEFAULTS, ...cfg }, date: '2026-08-21', due,
  model: { rows: [a], expired: { count: 0 } },
});
!/Open the full app|in the inbox|Follow-ups due/.test(appBody({}))
  ? pass('blank dashboard_url and cloud_url leave the mail without app links')
  : fail('blank URLs still render app links');
const linked = appBody(
  { dashboard_url: 'http://127.0.0.1:3000/', cloud_url: 'https://board.test/#' },
  [{ company: 'Gamma <i>', role: 'Designer', urgency: 'urgent', daysSinceApplication: 4 }],
);
linked.includes('href="http://127.0.0.1:3000/pipeline"') && linked.includes('href="http://127.0.0.1:3000/followups"')
  && linked.includes('href="https://board.test/#postings"') && /they replied · 4d/.test(linked)
  && linked.includes('Gamma &lt;i&gt;') && !linked.includes(':3000//')
  ? pass('dashboard and phone-board links render, trailing slashes folded, digest escaped')
  : fail('app links or follow-ups digest missing from the body');
/Shortlist on your phone<\/a> · <a[^>]*>Score at your desk/.test(linked) && linked.includes('3000/setup"')
  && !/Inbox|CV studio/.test(linked)
  ? pass('the postings CTA leads with the phone link and the desk labels match the nav')
  : fail('postings CTA is desk-only or desk labels drifted from the nav');

// The digest is optional: a tracker it cannot read must not cost the mail.
{
  const root = mkdtempSync(join(tmpdir(), 'notify-due-'));
  mkdirSync(join(root, 'data/applications.md'), { recursive: true }); // EISDIR on read
  const origErr = console.error;
  console.error = () => {};
  let run = null;
  try {
    run = composeRun({
      root, cfg: { ...DEFAULTS, to: 'me@example.com', dashboard_url: 'http://127.0.0.1:3000' },
      model: { rows: [a], expired: { count: 0 }, generated: '2026-08-21' },
      now: new Date('2026-08-21T00:00:00Z'),
    });
  } catch { /* asserted below */ } finally { console.error = origErr; rmSync(root, { recursive: true, force: true }); }
  run && run.mime !== '' && !run.html.includes('Follow-ups due')
    ? pass('an unreadable tracker drops the follow-ups digest, not the mail')
    : fail('a follow-ups digest failure killed the mail');
}

// Every dashboard link names its mail (&run=), and the state keeps that run's
// pending set so the dashboard can say how far the inbox has moved since.
{
  const root = mkdtempSync(join(tmpdir(), 'notify-run-'));
  mkdirSync(join(root, 'data'));
  const old = Array.from({ length: 14 }, (_, i) => ({ id: `2026-08-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`, pending: [] }));
  writeFileSync(join(root, 'data/alert-state.json'), JSON.stringify({ seen: [], strong: [], expired: 0, lastRun: old[13].id, runs: old }));
  let run = null;
  try {
    run = composeRun({
      root, tailnet: 'pc.tail.ts.net', cfg: { ...DEFAULTS, to: 'me@example.com', dashboard_url: 'http://127.0.0.1:3000', cloud_url: 'https://board.test' },
      model: { rows: [a, b], expired: { count: 0 }, generated: '2026-08-21' },
      now: new Date('2026-08-21T00:00:00Z'),
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  const hrefs = [...run.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  const dash = hrefs.filter((h) => h.startsWith('https://pc.tail.ts.net'));
  const runs = run.nextState.runs;
  dash.length > 5 && dash.every((h) => new URL(h).searchParams.get('run') === '2026-08-21T00:00:00.000Z')
    && hrefs.filter((h) => !h.startsWith('https://pc.tail.ts.net')).every((h) => !h.includes('run='))
    && runs.length === 14 && runs[0].id === old[1].id && runs[13].id === run.nextState.lastRun
    && JSON.stringify(runs[13].pending) === JSON.stringify([a.u, b.u])
    ? pass('every dashboard link carries the run id, postings do not, and the state keeps the last 14 runs\' pending sets')
    : fail(`run links or snapshots wrong: ${JSON.stringify({ dash: dash.slice(0, 3), n: runs.length })}`);
}

// The counts agree: the subject's "retired" is the Left-your-inbox count, the
// header reconciles with the last alert, and the snapshot bands sum to pending.
{
  const root = mkdtempSync(join(tmpdir(), 'notify-recon-'));
  mkdirSync(join(root, 'data'));
  const u = (n) => `https://x.test/r${n}`;
  const last = '2026-12-19T03:12:00.000Z';
  writeFileSync(join(root, 'data/alert-state.json'), JSON.stringify({ seen: [u(1), u(2), u(3)], strong: [], expired: 5, lastRun: last, runs: [{ id: last, pending: [u(1), u(2), u(3)] }] }));
  writeFileSync(join(root, 'data/pruned-log.tsv'), 'at\tkind\turl\tcompany\trole\treason\n'
    + `2026-12-19T03:08:00.000Z\taged\t${u(7)}\tOld\tBefore\tbefore the last alert\n`
    + `2026-12-19T15:06:00.000Z\taged\t${u(3)}\tAcme\tDesigner\taged out\n`
    + `2026-12-19T15:06:00.000Z\tlocation\t${u(9)}\tBeta\tEngineer\toff-policy\n`);
  let run = null;
  try {
    run = composeRun({
      root, tailnet: '', cfg: { ...DEFAULTS, to: 'me@example.com', min_match: 0 },
      model: { rows: [row({ u: u(1) }), row({ u: u(4), t: 'Platform Engineer', cb: 0, cbBand: 'blocked' })], expired: { count: 6 }, generated: '2026-12-19' },
      now: new Date('2026-12-19T15:12:00Z'),
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  const text = run.html.replace(/\s+/g, ' ');
  run.subject.includes('1 new') && run.subject.includes('2 retired') && run.counts.retired === 2
    && /Left your inbox since the last alert — 2/.test(text)
    && text.includes('3 at the last alert, 1 in, 2 out')
    && text.includes('1 of them arrived after the last alert and left before this one')
    && /1 strong · 0 ordinary · 0 low · 1 blocked · 6 expired to date/.test(text) && !/retired to date/.test(text)
    ? pass('subject retired = Left your inbox, the header reconciles with the last alert, and the bands include blocked')
    : fail(`counts disagree: ${run.subject} / ${text.match(/career-ops · [^<]*/)?.[0]} / ${text.match(/\d+ premier[^<]*/)?.[0]}`);
}

// Reposts fold: one row per company and title, the employer's URL kept over an
// aggregator's, and a repost of a role already mailed is not new.
{
  const { foldReposts } = await import('../notify-email.mjs');
  const emp = row({ u: 'https://jobs.ashbyhq.com/temporal/1', c: 'Temporal Technologies', t: 'Staff Solutions Architect, Enterprise', cb: 40 });
  const agg = row({ u: 'https://www.indeed.com/viewjob?jk=abc123', c: 'Temporal  Technologies', t: 'Staff Solutions Architect – Enterprise', cb: 44 });
  const other = row({ u: 'https://x.test/other', c: 'Cisco', t: 'Product Designer, Wireless Networking' });
  const blank = [row({ u: 'https://x.test/b1', c: '—', t: '—' }), row({ u: 'https://x.test/b2', c: '—', t: '—' })];
  const folded = foldReposts([agg, other, emp, ...blank]);
  folded.length === 4 && folded[0].u === emp.u && folded[0].copies === 1 && folded[1].copies === 0
    ? pass('reposts fold onto the employer URL, and rows missing a company or title never fold')
    : fail(`fold: ${JSON.stringify(folded.map((r) => [r.u, r.copies]))}`);

  const twin = row({ u: 'https://x.test/cisco-2', c: 'Cisco', t: 'Product Designer, Wireless Networking' });
  const root1 = mkdtempSync(join(tmpdir(), 'notify-fold-'));
  const run = composeRun({
    root: root1, tailnet: '', cfg: { ...DEFAULTS, to: 'me@example.com', min_match: 0 },
    model: { rows: [emp, agg, other, twin], expired: { count: 0 }, generated: '2026-12-19' },
    now: new Date('2026-12-19T15:12:00Z'),
  });
  rmSync(root1, { recursive: true, force: true });
  // No state: nothing seen, so the fold alone decides. Then with the employer row already mailed:
  const html = run.html.replace(/\s+/g, ' ');
  const root2 = mkdtempSync(join(tmpdir(), 'notify-fold2-'));
  mkdirSync(join(root2, 'data'));
  writeFileSync(join(root2, 'data/alert-state.json'), JSON.stringify({ seen: [emp.u], strong: [], expired: 0, lastRun: null }));
  const later = composeRun({ root: root2, tailnet: '', cfg: { ...DEFAULTS, to: 'me@example.com', min_match: 0 }, model: { rows: [emp, agg, other, twin], expired: { count: 0 } }, now: new Date('2026-12-19T15:12:00Z') });
  rmSync(root2, { recursive: true, force: true });
  run.counts.fresh === 2 && /New since the last alert — 2/.test(html) && (html.match(/· 2 listings/g) || []).length === 2
    && later.counts.fresh === 1 && later.nextState.seen.includes(agg.u)
    ? pass('the mail lists each role once with its listing count, and a repost of a mailed role is not new')
    : fail(`fold in mail: fresh ${run.counts.fresh}/${later.counts.fresh}`);
}

// A weak copy seen earlier, below the floor and so never mailed, does not hide
// a strong posting of the same role. C++ and C# do not fold together.
{
  const { repostKey } = await import('../notify-email.mjs');
  const weak = row({ u: 'https://www.linkedin.com/jobs/view/1', c: 'Acme', t: 'Firmware Engineer', cb: 41 });
  const strong = row({ u: 'https://boards.greenhouse.io/acme/jobs/2', c: 'Acme', t: 'Firmware Engineer', cb: 64 });
  const root3 = mkdtempSync(join(tmpdir(), 'notify-fold3-'));
  mkdirSync(join(root3, 'data'));
  writeFileSync(join(root3, 'data/alert-state.json'), JSON.stringify({ seen: [weak.u], strong: [], expired: 0, lastRun: null }));
  const r3 = composeRun({ root: root3, tailnet: '', cfg: { ...DEFAULTS, to: 'me@example.com', min_match: 42 }, model: { rows: [weak, strong], expired: { count: 0 } }, now: new Date('2026-12-19T15:12:00Z') });
  rmSync(root3, { recursive: true, force: true });
  r3.counts.fresh === 1 && repostKey({ c: 'Acme', t: 'C++ Engineer' }) !== repostKey({ c: 'Acme', t: 'C# Engineer' })
    ? pass('a weak copy never mailed does not hide a strong posting; C++ and C# stay apart')
    : fail(`weak copy: fresh ${r3.counts.fresh}`);
}

{
  const root = mkdtempSync(join(tmpdir(), 'notify-cfg-'));
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'config/alerts.yml'), 'alerts:\n  dashboard_url:\n  cloud_url: 3000\n');
  const cfg = loadConfig(root);
  rmSync(root, { recursive: true, force: true });
  cfg.dashboard_url === '' && cfg.cloud_url === '3000'
    ? pass('a null or numeric app URL loads as a string')
    : fail(`app URLs not coerced: ${JSON.stringify([cfg.dashboard_url, cfg.cloud_url])}`);
}

const url = toBase64Url(mime);
/^[A-Za-z0-9_-]+$/.test(url) && Buffer.from(url.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString() === mime
  ? pass('base64url round-trips and is URL-safe')
  : fail('base64url encoding is wrong');

// ── quiet run ────────────────────────────────────────────────────────────────

const quiet = composeRun({
  cfg: { ...DEFAULTS, to: 'me@example.com' },
  model: { rows: [], expired: { count: 0 }, generated: '2026-08-21' },
  now: new Date('2026-08-21T00:00:00Z'),
});
quiet.quiet && quiet.mime === ''
  ? pass('a run with nothing new composes no message at all')
  : fail('a quiet run still produced a message');

const probe = composeRun({
  cfg: { ...DEFAULTS, to: 'me@example.com' },
  model: { rows: [], expired: { count: 0 }, generated: '2026-08-21' },
  now: new Date('2026-08-21T00:00:00Z'),
  test: true,
});
!probe.quiet && probe.mime !== '' && probe.subject.startsWith('[test] ')
  ? pass('a test run composes a tagged message even when nothing changed')
  : fail('a test run stayed quiet or went out untagged');

// ── credentials ──────────────────────────────────────────────────────────────

credentialsFrom({}).missing.length === 3
  ? pass('absent credentials are reported, not guessed at')
  : fail('credential check is wrong');

credentialsFrom({ GMAIL_CLIENT_ID: 'i', GMAIL_CLIENT_SECRET: 's', GMAIL_REFRESH_TOKEN: 'r' }).refreshToken === 'r'
  ? pass('the ingest token is accepted as a fallback so the failure surfaces at the API')
  : fail('fallback token not read');

// ── send failure must not look like success ──────────────────────────────────

const env = { GMAIL_CLIENT_ID: 'i', GMAIL_CLIENT_SECRET: 's', GMAIL_SEND_REFRESH_TOKEN: 'r' };
const okToken = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ access_token: 't' }) });

let threw = null;
try {
  await sendRaw('x', {
    env,
    fetchFn: async (u) => (u.includes('token')
      ? okToken()
      : { ok: false, status: 403, text: async () => JSON.stringify({ error: { message: 'Request had insufficient authentication scopes.' } }) }),
  });
} catch (e) { threw = e; }
threw instanceof GmailSendError && /403/.test(threw.message)
  ? pass('a scope rejection throws, so the caller leaves state untouched')
  : fail('a failed send did not throw');

let leaked = null;
try {
  await sendRaw('x', {
    env,
    fetchFn: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: 'invalid_grant', refresh_token: 'r' }) }),
  });
} catch (e) { leaked = e; }
leaked && !leaked.message.includes('r"') && leaked.message.includes('invalid_grant')
  ? pass('a token-exchange failure names the error without echoing the credential')
  : fail(`token failure message may leak: ${leaked && leaked.message}`);

const sent = await sendRaw('x', {
  env,
  fetchFn: async (u) => (u.includes('token') ? okToken() : { ok: true, status: 200, text: async () => JSON.stringify({ id: 'm1' }) }),
});
sent === 'm1'
  ? pass('a successful send returns the message id')
  : fail('send did not return an id');

// A blip must not cost a 12-hour run, and a request that may have gone out must not be repeated.
{
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const replies = (...list) => {
    let sends = 0;
    return { count: () => sends, fetchFn: async (u) => {
      if (u.includes('token')) return okToken();
      const r = list[Math.min(sends++, list.length - 1)];
      if (r instanceof Error) throw r;
      return { ok: r < 300, status: r, text: async () => JSON.stringify({ id: 'm2' }) };
    } };
  };
  const netError = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  const blip = replies(netError('ENOTFOUND'), 503, 200);
  const id = await sendRaw('x', { env, sleep, fetchFn: blip.fetchFn });
  id === 'm2' && blip.count() === 3 && waits.length === 2
    ? pass('a DNS failure and a 503 are retried, then the mail goes out')
    : fail(`retry: id ${id}, sends ${blip.count()}, waits ${waits}`);

  const down = replies(503);
  const dropped = replies(netError('ECONNRESET'));
  const refused = replies(403);
  const errs = [];
  for (const r of [down, dropped, refused]) await sendRaw('x', { env, sleep, fetchFn: r.fetchFn }).catch((e) => errs.push(e));
  errs.length === 3 && down.count() === 4 && dropped.count() === 1 && refused.count() === 1
    ? pass('retries are bounded, and a dropped connection or a 403 is not repeated')
    : fail(`bounds: ${errs.length} errors, sends ${[down, dropped, refused].map((r) => r.count())}`);
}

// The mail says which boards the last scan missed, and links each posting into
// the dashboard when Tailscale makes it reachable from the phone.
{
  const tsv = 'timestamp\tcompany\tstatus\n'
    + '2026-12-16T03:00:00Z\tOld Co\tnetwork\n'
    + '2026-12-17T03:00:00Z\tAcme\treachable\n2026-12-17T03:00:00Z\tMicrosoft\tpartial\n'
    + '2026-12-17T03:00:00Z\tDeloitte\trate_limited\n2026-12-17T03:00:00Z\tEmpty Co\tempty\n';
  const s = unreadSources(tsv);
  JSON.stringify(s) === JSON.stringify({ failed: [{ company: 'Deloitte', why: 'rate-limited' }], partial: ['Microsoft'] })
    ? pass('unreadSources reads only the last run, and leaves out reachable and empty boards')
    : fail(`unreadSources: ${JSON.stringify(s)}`);

  const row = { c: 'Acme', t: 'Design Engineer', u: 'https://boards.example/acme/1?x=1', cb: 80, cbBand: 'premier', seg: 'Remote', age: 1 };
  const model = { rows: [row], expired: { count: 0 } };
  const cfg = { ...DEFAULTS, dashboard_url: 'http://127.0.0.1:3000', cloud_url: 'https://board.test/#' };
  const tail = composeBody({ fresh: [row], upgraded: [], model, cfg, date: '2026-12-17', tailnet: 'pc.tail.ts.net', sources: s });
  const local = composeBody({ fresh: [row], upgraded: [], model, cfg, date: '2026-12-17' });
  tail.includes('href="https://pc.tail.ts.net/pipeline?focus=https%3A%2F%2Fboards.example%2Facme%2F1%3Fx%3D1"')
    && tail.includes('>posting</a>') && !tail.includes('board.test') && !tail.includes('127.0.0.1')
    && /Not read:<\/b> Deloitte \(rate-limited\)/.test(tail) && /Partly read:<\/b> Microsoft/.test(tail)
    ? pass('with a tailnet name, rows open on the dashboard, the posting link stays, and missed boards are listed')
    : fail('tailnet mail links or sources section wrong');
  const leaving = composeBody({ fresh: [], upgraded: [], model, cfg, date: '2026-12-17', tailnet: 'pc.tail.ts.net', expiring: [{ ...row, left: 1 }] });
  (tail.match(/href="https:\/\/pc\.tail\.ts\.net\/pipeline\?tab=INBOX"/g) || []).length === 1
    && (leaving.match(/href="https:\/\/pc\.tail\.ts\.net\/pipeline\?tab=INBOX"/g) || []).length === 1
    && /Shortlist or score them in the inbox/.test(leaving)
    ? pass('the new-postings and leaving-soon sections each link the inbox tab')
    : fail('inbox links missing or doubled');
  const many = Array.from({ length: 3 }, (_, i) => ({ ...row, u: `https://boards.example/acme/${i}`, left: 1 }));
  const left = many.map((r) => ({ at: '2026-12-17T03:00:00Z', kind: 'aged', url: r.u, company: 'Acme', role: 'Designer', reason: 'aged out' }));
  const over = composeBody({ fresh: many, upgraded: [], model, cfg: { ...cfg, max_rows: 1 }, date: '2026-12-17', tailnet: 'pc.tail.ts.net', week: many, expiring: many, pruned: left });
  const plain = composeBody({ fresh: many, upgraded: [], model, cfg: { ...DEFAULTS, max_rows: 1 }, date: '2026-12-17', week: many, expiring: many, pruned: left });
  (over.match(/<a href="https:\/\/pc\.tail\.ts\.net\/pipeline\?tab=INBOX"[^>]*>\+ 2 more/g) || []).length === 4
    && !/data\//.test(over) && !/data\//.test(plain) && /\+ 2 more left the inbox/.test(plain) && !/<a [^>]*>\+ 2/.test(plain)
    ? pass('every "+ N more" line links the inbox, and no mail names a file path')
    : fail('"+ N more" links or a file path in the mail');
  local.includes(`href="${row.u.replace('&', '&amp;')}"`) && local.includes('board.test') && !local.includes('focus=') && !local.includes('Sources not fully read')
    ? pass('without Tailscale the mail keeps its old links and has no sources section without health data')
    : fail('fallback mail changed');

  const f = composeFailure({ what: 'the scan step failed, so no alert went out', when: new Date('2026-12-17T15:05:00') });
  f.subject === 'career-ops: the 2026-12-17 run stopped' && f.html.includes('stopped: the scan step failed')
    ? pass('composeFailure names the run and the step that stopped it')
    : fail(`composeFailure: ${f.subject}`);
}

// ── band ids stay in sync with the scorer ────────────────────────────────────
// The mailer paints and counts by band id. When callback-score renamed its
// bands, nothing here noticed, because every fixture above supplies its own
// band string. This is the check that catches the next rename.
const ids = new Set(BANDS.map(b => b.id));
const unknownColors = Object.keys(BAND_COLOR).filter(k => !ids.has(k));
unknownColors.length === 0
  ? pass('every band the mailer colours is a band the scorer emits')
  : fail(`BAND_COLOR names bands the scorer does not emit: ${unknownColors.join(', ')}`);

const counted = composeBody({
  fresh: [], upgraded: [], cfg: { ...DEFAULTS },
  model: { rows: BANDS.map(b => row({ cbBand: b.id })), expired: { count: 0 } },
  date: '2026-08-24',
});
BANDS.filter(b => b.id !== 'blocked').every(b => counted.includes(b.id))
  ? pass('the snapshot line counts the bands the scorer actually emits')
  : fail('the snapshot line names bands that no longer exist');

// ── best of this week ────────────────────────────────────────────────────────
// Local Monday, not UTC: the 19:00 Pacific Sunday run is Monday in UTC and
// must still report the week that is ending.
weekStartOf(new Date(2026, 10, 22, 19, 0)) === '2026-11-16'
  && weekStartOf(new Date(2026, 10, 16, 8, 0)) === '2026-11-16'
  && weekStartOf(new Date(2026, 10, 23, 7, 0)) === '2026-11-23'
  ? pass('the week starts on the local Monday and rolls over on the next one')
  : fail('weekStartOf picked the wrong Monday');

const seen = new Map([
  ['https://x.test/new-hi', { seen: '2026-11-18' }],
  ['https://x.test/new-lo', { seen: '2026-11-17' }],
  ['https://x.test/new-mid', { seen: '2026-11-16T09:00:00' }],
  ['https://x.test/old', { seen: '2026-11-15' }],
]);
const top = weekTop([
  row({ u: 'https://x.test/new-lo', cb: 30 }),
  row({ u: 'https://x.test/old', cb: 95 }),
  row({ u: 'https://x.test/new-mid', cb: 60 }),
  row({ u: 'https://x.test/unknown', cb: 99 }),
  row({ u: 'https://x.test/new-hi', cb: 88 }),
], seen, '2026-11-16', 42);
top.map(r => r.u).join() === 'https://x.test/new-hi,https://x.test/new-mid'
  ? pass('the weekly table keeps this week\'s rows at or above min_match, highest first')
  : fail(`weekTop returned ${top.map(r => r.u).join()}`);

const weekly = composeBody({
  fresh: [], upgraded: [], cfg: { ...DEFAULTS },
  model: { rows: [], expired: { count: 0 } }, date: '2026-11-19',
  week: [row()], weekStart: '2026-11-16',
});
const noWeekly = composeBody({
  fresh: [], upgraded: [], cfg: { ...DEFAULTS },
  model: { rows: [], expired: { count: 0 } }, date: '2026-11-19',
});
weekly.includes('Best of this week (since 2026-11-16)') && !noWeekly.includes('Best of this week')
  ? pass('the body carries the weekly table only when the week has rows')
  : fail('the weekly table rendered wrongly');
weekly.indexOf('No new postings this run.') < weekly.indexOf('Best of this week')
  ? pass('a quiet run says so before the weekly table')
  : fail('the weekly table came before the quiet-run line');

// ── weekly skills digest ─────────────────────────────────────────────────────

const cv = `# Jo
## Skills

- **Languages:** C, C++, Python
- **Design:** Adobe Creative Suite (Photoshop, Illustrator), WCAG & Section 508 Compliance
- **Tools:** Linux (OpenSUSE/Ubuntu/Yocto Project custom distribution build)

## Experience
- Kafka at work`;
const terms = cvSkillTerms(cv);
['C', 'C++', 'Python', 'Adobe Creative Suite', 'Photoshop', 'Illustrator', 'WCAG', 'Section 508 Compliance', 'Linux', 'OpenSUSE']
  .every(x => terms.includes(x)) && !terms.includes('Kafka') && !terms.some(x => /custom distribution/.test(x))
  ? pass('the word bank is the CV Skills section, parentheticals split, long descriptions and other sections left out')
  : fail(`cvSkillTerms returned ${terms.join(' | ')}`);

const c = termPattern('C');
c.test('Strong C and C++.') && c.test('embedded C.') && !c.test('C-suite access') && !c.test('Washington, D.C.') && !c.test('c programs')
  ? pass('a one-letter skill matches the language, not C-suite, D.C. or lowercase prose')
  : fail('termPattern("C") matched wrongly');

{
  const root = mkdtempSync(join(tmpdir(), 'skills-'));
  mkdirSync(join(root, 'data/jd-cache'), { recursive: true });
  const jd = (u, text) => writeFileSync(join(root, 'data/jd-cache', createHash('sha1').update(u).digest('hex') + '.txt'), text);
  jd('https://x.test/a', 'We use Rust and C. Kubernetes a plus. Rust again.');
  jd('https://x.test/b', 'Please enable JavaScript in your browser. Rust, Photoshop and Zephyr RTOS.');
  jd('https://x.test/c', 'Kubernetes and Zephyr. You need to enable javascript to run this app.');
  jd('https://x.test/old', 'Rust Rust Rust');
  jd('https://x.test/gated', 'Rust');
  const firstSeen = new Map([
    ['https://x.test/a', { seen: '2026-11-17' }], ['https://x.test/b', { seen: '2026-11-18' }],
    ['https://x.test/c', { seen: '2026-11-18' }], ['https://x.test/old', { seen: '2026-11-10' }],
    ['https://x.test/gated', { seen: '2026-11-18' }], ['https://x.test/unread', { seen: '2026-11-18' }],
  ]);
  const rows = ['a', 'b', 'c', 'old', 'unread'].map(k => row({ u: `https://x.test/${k}` })).concat(row({ u: 'https://x.test/gated', cb: 0 }));
  const s = weekSkills({ rows, firstSeen, since: '2026-11-16', root, cv: cv + '\n- k8s', extra: ['Zephyr', 'JavaScript'] });
  const by = Object.fromEntries(s.top.map(x => [x.name, x]));
  s.found === 4 && s.read === 3
    && by.Rust?.n === 2 && by.Rust.have === false
    && by.Kubernetes?.n === 2 && by.Kubernetes.have === true
    && by.Zephyr?.n === 2 && by.Zephyr.have === false
    && !by.C && !by.Photoshop && !by.JavaScript
    ? pass('skills count once per posting this week, gated and older rows out, k8s on the CV counts as Kubernetes, singletons and enable-JavaScript banners dropped')
    : fail(`weekSkills returned ${JSON.stringify(s)}`);

  const body = composeBody({ fresh: [], upgraded: [], cfg: { ...DEFAULTS }, model: { rows: [], expired: { count: 0 } }, date: '2026-11-19', weekStart: '2026-11-16', skills: s });
  const none = composeBody({ fresh: [], upgraded: [], cfg: { ...DEFAULTS }, model: { rows: [], expired: { count: 0 } }, date: '2026-11-19', weekStart: '2026-11-16', skills: { found: 0, read: 0, top: [] } });
  body.includes("Skills in this week's postings") && body.includes('not on your CV: <b>Rust</b> (2)') && !none.includes('Skills in this week')
    ? pass('the body shows the skills chips and the top gaps, and no section when nothing repeats')
    : fail('the skills section rendered wrongly');
  rmSync(root, { recursive: true, force: true });
}

// ── inbox age-out notice ──
{
  const { expiringSoon, prunedSince } = await import('../notify-email.mjs');
  const { prunedLogLines, PRUNED_LOG_HEADER } = await import('../prune-pipeline.mjs');
  const { normalizeUrlForDedup } = await import('../scan.mjs');
  const row = (u, cb) => ({ u, c: 'Acme', t: 'Designer', cb, cbBand: 'strong', seg: 'Remote', age: 1 });
  const seen = new Map([
    [normalizeUrlForDedup('https://x.test/1'), '2026-12-02'], // 13 days: 1 day left
    [normalizeUrlForDedup('https://x.test/2'), '2026-12-10'], // 5 days: not yet
    [normalizeUrlForDedup('https://x.test/3'), '2026-12-03'], // shortlisted
    [normalizeUrlForDedup('https://x.test/4'), '2026-12-01'], // below the match floor
  ]);
  const soon = expiringSoon([row('https://x.test/1', 60), row('https://x.test/2', 60), row('https://x.test/3', 60), row('https://x.test/4', 10)], seen, '2026-12-15',
    { maxAge: 14, warn: 3, min: 42, keep: new Set([normalizeUrlForDedup('https://x.test/3')]) });
  soon.length === 1 && soon[0].u === 'https://x.test/1' && soon[0].left === 1
    ? pass('the digest warns about a match the age-out drops within the window, not a shortlisted or low one')
    : fail(`expiringSoon picked ${JSON.stringify(soon.map((r) => [r.u, r.left]))}`);

  const order = expiringSoon([row('https://x.test/5', 90), row('https://x.test/6', 40), row('https://x.test/7', 70)],
    new Map([[normalizeUrlForDedup('https://x.test/5'), '2026-12-03'], [normalizeUrlForDedup('https://x.test/6'), '2026-12-01'], [normalizeUrlForDedup('https://x.test/7'), '2026-12-01']]),
    '2026-12-15', { maxAge: 14, warn: 3 });
  order.map((r) => `${r.left}:${r.cb}`).join(' ') === '0:70 0:40 2:90'
    ? pass('leaving rows sort by days left, then match')
    : fail(`leaving order: ${order.map((r) => `${r.left}:${r.cb}`).join(' ')}`);

  const pipelineText = '## Pending\n- [ ] https://x.test/9 | Acme | Staff Designer | Remote | posted: 2026-11-01\n';
  const lines = prunedLogLines(pipelineText, [{ url: 'https://x.test/9', kind: 'aged', reason: 'aged out (found 2026-11-01, 44 days > 14)' }], '2026-12-15T15:00:00.000Z');
  const log = [PRUNED_LOG_HEADER, 'old\taged\thttps://x.test/0\tOld\tRole\tr', ...lines].join('\n');
  const since = prunedSince(log.replace('old', '2026-12-14T00:00:00.000Z'), '2026-12-14T12:00:00.000Z');
  since.length === 1 && since[0].company === 'Acme' && since[0].role === 'Staff Designer' && since[0].kind === 'aged'
    ? pass('the pruned log carries company, role and reason, and the digest reads only entries after the last alert')
    : fail(`prunedSince read ${JSON.stringify(since)}`);

  const body = composeBody({ fresh: [], upgraded: [], cfg: DEFAULTS, date: '2026-12-15', model: { rows: [], expired: { count: 0 } }, expiring: soon, pruned: since });
  /Leaves your inbox within 3 days — 1/.test(body) && /Left your inbox since the last alert — 1/.test(body) && body.includes('Staff Designer')
    && /Where \/ days left/.test(body) && /1d left/.test(body)
    ? pass('the mail shows both age-out sections, and leaving rows show days left')
    : fail('age-out sections missing from the mail');
}

// ── the warning and the prune agree on the boundary ──
{
  const { expiringSoon } = await import('../notify-email.mjs');
  const { buildPolicy, planPrune } = await import('../prune-pipeline.mjs');
  const { normalizeUrlForDedup } = await import('../scan.mjs');
  const URL = 'https://x.test/edge';
  const firstSeen = new Map([[normalizeUrlForDedup(URL), '2026-12-01']]);
  const text = `## Pending\n\n- [ ] ${URL} | Acme | Designer | Remote | posted: 2026-12-01\n\n## Processed\n`;
  const prunedOn = (today) => planPrune(text, new Map(), { today, policy: buildPolicy({ firstSeen, maxAgeDays: 14, today }) }).moved.length;
  const warnedOn = (today) => expiringSoon([{ u: URL, cb: 90 }], firstSeen, today, { maxAge: 14, warn: 3 }).length;
  const ok = warnedOn('2026-12-13') === 1 && prunedOn('2026-12-13') === 0
    && warnedOn('2026-12-15') === 1 && prunedOn('2026-12-15') === 0
    && prunedOn('2026-12-16') === 1 && warnedOn('2026-12-16') === 0
    && warnedOn('2026-12-11') === 0;
  ok ? pass('a match is warned about on each of its last 3 days in the inbox and pruned only after them')
    : fail(`warn/prune boundary drifted: warn 11→${warnedOn('2026-12-11')} 13→${warnedOn('2026-12-13')} 15→${warnedOn('2026-12-15')} 16→${warnedOn('2026-12-16')}; prune 15→${prunedOn('2026-12-15')} 16→${prunedOn('2026-12-16')}`);
}

// ── the digest does not warn about a row the strong-match shield keeps ──
{
  const root = mkdtempSync(join(tmpdir(), 'notify-shield-'));
  try {
    mkdirSync(join(root, 'data'));
    mkdirSync(join(root, 'config'));
    const PREMIER = 'https://x.test/premier';
    const STRONG = 'https://x.test/strong';
    writeFileSync(join(root, 'config/profile.yml'), 'candidate:\n  full_name: Test\n');
    writeFileSync(join(root, 'data/ui-state.json'), '{"shortlist":[]}');
    writeFileSync(join(root, 'data/pipeline.md'), `## Pending\n\n- [ ] ${PREMIER} | Acme | Designer | Remote | rank: 5/5 — title\n- [ ] ${STRONG} | Beta | Designer | Remote | rank: 3/5 — title\n\n## Processed\n`);
    writeFileSync(join(root, 'data/scan-history.tsv'), `url\tfirst_seen\tportal\ttitle\tcompany\tstatus\n${PREMIER}\t2026-12-02\tx\tDesigner\tAcme\tadded\n${STRONG}\t2026-12-02\tx\tDesigner\tBeta\tadded\n`);
    const rows = [PREMIER, STRONG].map((u) => ({ u, c: 'Acme', t: 'Designer', cb: 90, cbBand: 'strong', seg: 'Remote', age: 1 }));
    const html = () => composeRun({
      root, cfg: { ...DEFAULTS, to: 'me@example.com' },
      model: { rows, expired: { count: 0 }, generated: '2026-12-15' },
      now: new Date('2026-12-15T20:00:00Z'),
    }).html;
    const shielded = html();
    rmSync(join(root, 'config/profile.yml'));
    const bare = html();
    /Leaves your inbox within 3 days — 1/.test(shielded) && /Leaves your inbox within 3 days — 1/.test(bare)
      ? pass('the digest skips a Premier row the shield keeps, with a profile or without one')
      : fail(`shield vs digest: with profile ${/Leaves your inbox[^<]*/.exec(shielded)?.[0]}, without ${/Leaves your inbox[^<]*/.exec(bare)?.[0]}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
