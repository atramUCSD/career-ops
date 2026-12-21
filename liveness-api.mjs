// @ts-check
/**
 * liveness-api.mjs — zero-token liveness check for ATS-hosted job postings.
 *
 * Many postings live on ATS platforms (Greenhouse, Lever, Ashby, Workday, ...) that
 * expose a public JSON endpoint. We can confirm whether a posting is still live by
 * hitting that endpoint directly — no browser, no LLM tokens — and only fall back to
 * the Playwright check (liveness-browser.mjs) for non-ATS pages or when the API is
 * inconclusive. This is the cheap first rung of the liveness ladder.
 *
 * CONSERVATIVE BY DESIGN: a false "expired" is worse than the status quo (the user
 * misses a real job). So we return `expired` only on a definitive signal — a
 * 404/410, or a closed marker the provider's `interpret` step recognises — and for
 * anything ambiguous (unknown ATS, redirect, 429/5xx, network/timeout) we return
 * `null` (→ caller falls back to Playwright).
 *
 * Three endpoint shapes:
 *   - Per-job (Greenhouse, Lever, Workday): the URL maps to a single-job endpoint,
 *     so a 200 is itself proof the posting is live. Workday also reads its 403
 *     body, whose error code tells a withdrawn posting apart from a blocked
 *     request.
 *   - Org-level (Ashby): the URL maps to the org's whole job board. A 200 only
 *     proves the board exists, so the provider's `interpret` step parses the board
 *     and confirms THIS posting is still listed before returning active/expired.
 *     (Ashby pages are JS-rendered, so the browser/static rung sees only nav/footer
 *     and false-reports live postings as expired — this API rung is authoritative.)
 *   - Per-job HTML (LinkedIn): the guest endpoint returns the rendered posting as
 *     HTML and answers 200 for closed postings too, so `interpret` reads two
 *     independent signals out of the body and only concludes when they agree.
 *     Zoho Recruit and UltiPro are the same shape: their posting pages embed
 *     the record and answer 200 for a removed posting too, so `interpret` reads
 *     the body.
 *
 * SSRF-safe by construction: the request URL is built from a FIXED, hard-coded API
 * host plus path segments extracted from the posting URL with a strict charset
 * (no slashes / traversal), and server-side redirects are refused.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHimalayasPosting, retrieveHimalayasPosting } from './himalayas-posting.mjs';
import { DEFAULT_USER_AGENT, BROWSER_LIKE_USER_AGENT } from './user-agent.mjs';
import { classifyFullListAbsence } from './liveness-core.mjs';

import { parseWwrFeed } from './providers/weworkremotely.mjs';
import { hireHiveTenantOf } from './providers/hirehive.mjs';
import { ZOHO_HOST_RE, isZohoRecordClosed, parseZohoDetailPage } from './providers/zoho-recruit.mjs';
import { HOST_RE as ULTIPRO_HOST_RE, extractCandidateOpportunityDetail } from './providers/ultipro.mjs';
import { BOARD_URL as ATLASSIAN_BOARD_URL, parseListings as parseAtlassianListings } from './providers/atlassian.mjs';
import { VEJ_KEY_MONITOR } from './providers/vdab.mjs';
import { GEM_API_URL, JOB_DETAIL_QUERY as GEM_JOB_QUERY } from './providers/gem.mjs';
import { PATH_BREAKING_CHAR, PATH_BREAKING_CHAR_ENCODED_ONCE } from './providers/arbeitsagentur.mjs';
import { resolveHibobTenant } from './providers/hibob.mjs';
import { cxsTenantFromHost } from './providers/workday.mjs';
import { atsVendorOf } from './ats-vendor.mjs';
import { linkedInJobId, linkedInGuestUrl } from './lib/linkedin-url.mjs';
import { getCareerOpsRoot } from './path-resolver.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));

const TIMEOUT_MS = 8_000;
// Arbeitsagentur: the hexadecimal digits of an encoded character can be in either case.
const PATH_BREAKING_CHAR_ENCODED_ONCE_RE = new RegExp(PATH_BREAKING_CHAR_ENCODED_ONCE, 'gi');
// Strict path-segment charset. Anything with a slash, dot-dot, or other char is
// rejected before it can reach the fixed-host API URL template. The one escape
// allowed is %20, because some Ashby org slugs contain a space (#5018). A space
// cannot end a segment or form a traversal; %2F and every other escape still fail.
const SAFE_SEGMENT = /^(?:[A-Za-z0-9._-]|%20)+$/;

// Most providers extract single path segments (SAFE_SEGMENT covers those directly).
// Workday's job path is genuinely multi-segment (a location slug + a title slug,
// e.g. "Toronto-ON-CAN/Agentic-AI-Engineer_R260010125"), so a `parts` value may
// itself contain slashes. This still validates every individual segment against
// the same strict charset (and rejects ".." in any of them) — it only relaxes
// "no slash at all" to "no *unsafe* content between slashes", so the traversal/
// injection guarantee is unchanged.
function isSafeValue(v) {
  if (typeof v !== 'string' || v.length === 0) return false;
  // SAFE_SEGMENT's charset includes "." (some real segments use dots), so ".."
  // alone passes that regex — same as the single-segment guard in
  // resolveAtsApi below, the explicit `!includes('..')` check per segment is
  // load-bearing, not redundant with the regex test.
  return v.split('/').every((seg) => seg.length > 0 && SAFE_SEGMENT.test(seg) && !seg.includes('..'));
}

// Each ATS: detect its posting URL, then map to a public JSON API URL.
// `match` returns the extracted path params (or null); `api` builds the FIXED-host URL.
// Optional per-provider fields:
//   `timeoutMs`  — override the default fetch timeout (slow/rate-limited APIs).
//   `throttleMs` — minimum interval between our requests to this provider.
//   `accept`     — override the Accept header (providers that answer in HTML).
//   `headers`    — extra request headers (APIs gated on a public client key),
//                  or a function of the extracted params that returns them
//                  (see the `hibob` entry; resolved in resolveAtsApi). A
//                  zero-argument async function resolves a RUNTIME credential
//                  (an OAuth token, a rotating JWT) per request: resolving to
//                  null skips the rung cleanly — no request, no verdict,
//                  never a throw.
//   `method`     — HTTP method of the API request; defaults to GET.
//   `body`       — builds the request body from the extracted params, for an
//                  endpoint that only answers a POST (see the `meituan` entry).
//   `interpret`  — read the response body to decide liveness (org-level APIs
//                  where a 200 alone doesn't prove THIS posting is live, and
//                  per-job APIs that answer 200 for a closed posting). The third
//                  argument is the request's abort signal, for a provider that
//                  needs a second request to decide (see the `hibob` entry).
//   `interpretStatuses` — the statuses whose body `interpret` reads; defaults
//                  to [200]. A provider that answers a closed posting with an
//                  error status carrying a recognisable body lists that status
//                  here instead (see the `workday` entry); a 200 it leaves out
//                  takes the default per-job reading, proof the posting is live.
//                  A 404 or 410 listed here is read the same way, in place of
//                  the 404 rule below (see the `nofluffjobs` entry).
//   `api404Authoritative` — defaults to true (a 404/410 means gone). Set to
//                  false when the provider's public API can 404 a posting that
//                  is still genuinely live elsewhere (see the `lever` entry).
//   `interpretOther` — claim a status the module otherwise treats as inconclusive
//                  (Workday's 403 for an unpublished posting), when the ATS answers
//                  there with an app-level verdict rather than a transport failure.
//   `interpretGone` — read a 404/410 body before trusting it as `expired`. Needed
//                  where the endpoint returns the same status for "this posting is
//                  gone" and "you asked about the wrong board", which are opposite
//                  answers. Returning null there falls back to the browser instead
//                  of purging a live posting.
const GREENHOUSE_BOARD_HOSTS = new Set([
  'boards.greenhouse.io',
  'boards.eu.greenhouse.io',
  'job-boards.greenhouse.io',
  'job-boards.eu.greenhouse.io',
]);
const SR_POSTING_PATH_RE = /^\/([^/]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9]+)(?:-[^/]*)?\/?$/i;

const ATS_PROVIDERS = [
  {
    id: 'greenhouse-embedded',
    // A careers page on the employer's OWN domain that embeds a Greenhouse board
    // exposes only ?gh_jid — e.g. databricks.com/company/careers/open-positions/job
    // ?gh_jid=8546367002. The board token is not in the URL. 145 of the 228
    // postings this module once could not check were of this shape.
    //
    // Greenhouse's embed endpoint answers with a redirect naming the board
    // (?for=), which is authoritative, so it is asked first. A second per-job API
    // request is still required, because even a closed job can have an embed
    // redirect. A redirect that is present but fails validation is refused
    // outright: that is a wrong answer, not a missing one.
    //
    // Only when there is no redirect at all does the careers domain's name stand
    // in for the token (databricks.com -> "databricks", careers.airbnb.com ->
    // "airbnb"). That is a guess, and the per-job endpoint answers {"error":"Job
    // not found"} both for a removed posting and for a board that does not
    // exist, so followEmbed confirms the board exists before asking for the job.
    // Scanners often record these pages as plain http (http://block.xyz/careers/
    // jobs/N?gh_jid=N); only the gh_jid matters and both API hosts are fixed, so
    // the page's scheme is accepted. Without this the posting fell to the browser,
    // which timed out or saw the id dropped by a redirect and answered uncertain.
    acceptsHttp: true,
    match(u) {
      if (GREENHOUSE_BOARD_HOSTS.has(u.hostname)) {
        if (u.protocol !== 'https:' || !/^\/embed\/job_app\/?$/.test(u.pathname) || u.searchParams.has('for')) return null;
        const id = u.searchParams.get('token');
        return id && /^\d+$/.test(id) ? { id } : null;
      }
      // greenhouse.io hosts carry the real board token in their path (next entry).
      if (/(^|\.)greenhouse\.io$/.test(u.hostname)) return null;
      const id = u.searchParams.get('gh_jid');
      if (!id || !/^\d+$/.test(id)) return null;
      const labels = u.hostname.toLowerCase().split('.');
      const boardHint = labels.length >= 2 ? labels[labels.length - 2] : '';
      return /^[a-z0-9-]+$/.test(boardHint) ? { id, boardHint } : { id };
    },
    api: ({ id }) => `https://boards.greenhouse.io/embed/job_app?token=${id}`,
    async followEmbed(res, parts, signal) {
      const { id, boardHint } = parts;
      // A closed job answers the embed with 404 and no board; some pages answer
      // 200 with no redirect. Either way the per-job API is asked on the board
      // the careers domain names, once that board is known to exist, so a 404
      // there reads as removed, as on any mapped Greenhouse board. A guessed
      // board that does not exist leaves the posting to the browser.
      if ((res.status === 404 || res.status === 200) && boardHint) {
        const board = await fetch(`https://boards-api.greenhouse.io/v1/boards/${boardHint}`, {
          headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json' },
          redirect: 'error',
          signal,
        });
        await board.body?.cancel().catch(() => {});
        return board.status === 200 ? `https://boards-api.greenhouse.io/v1/boards/${boardHint}/jobs/${id}` : null;
      }
      if (res.status !== 301 && res.status !== 302) return null;
      let target;
      try { target = new URL(res.headers.get('location'), 'https://boards.greenhouse.io'); }
      catch { return null; }
      if (target.protocol !== 'https:' || !/(^|\.)greenhouse\.io$/.test(target.hostname)) return null;
      const board = target.searchParams.get('for');
      // The board is one URL path segment. isSafeValue also accepts Workday's
      // multi-segment paths, so reject a decoded slash here explicitly.
      if (!isSafeValue(board) || board.includes('/') || target.searchParams.get('token') !== id) return null;
      parts.board = board;
      return `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}`;
    },
    async interpretGone(res) {
      return { result: 'expired', code: 'greenhouse-embedded_api_gone', reason: `ATS API ${res.status} — posting removed` };
    },
  },
  {
    id: 'greenhouse',
    // boards[.eu].greenhouse.io and job-boards[.eu].greenhouse.io: /{board}/jobs/{id} or /embed/job_app?for={board}&token={id}
    match(u) {
      if (!GREENHOUSE_BOARD_HOSTS.has(u.hostname)) return null;
      const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)\/?$/);
      if (m && m[1].toLowerCase() !== 'embed') return { board: m[1], id: m[2] };
      if (!/^\/embed\/job_app\/?$/.test(u.pathname)) return null;
      const board = u.searchParams.get('for');
      const id = u.searchParams.get('token');
      return board && !board.includes('/') && id && /^\d+$/.test(id) ? { board, id } : null;
    },
    api: ({ board, id }) => `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}`,
  },
  {
    id: 'icims',
    // {tenant}.icims.com/jobs/{id}/{slug}/job — iCIMS renders the posting inside an
    // IFRAME, so a headless browser reads the page chrome and nothing else. That is
    // what made every live Peraton posting classify as expired via insufficient
    // content. Requesting the iframe's own URL (`in_iframe=1`) returns the posting
    // body directly over plain HTTP, and iCIMS answers a removed posting with a
    // 410 Gone — an authoritative signal the browser rung never sees.
    match(u) {
      const host = u.hostname.match(/^([\w-]+)\.icims\.com$/);
      if (!host) return null;
      const m = u.pathname.match(/^\/jobs\/(\d+)\//);
      return m ? { tenant: host[1], id: m[1] } : null;
    },
    // Host is derived rather than fixed, as it is for Lever: the pattern above pins
    // it to a single safe label under the literal icims.com domain, and isSafeValue
    // re-checks that label before it reaches the template.
    api: ({ tenant, id }) => `https://${tenant}.icims.com/jobs/${id}/job?in_iframe=1`,
    accept: 'text/html',
  },
  {
    id: 'lever',
    // jobs.(eu.)?lever.co/{slug}/{id}[/apply]
    match(u) {
      if (atsVendorOf(u.href) !== 'lever') return null;
      const host = u.hostname.match(/^jobs\.((?:eu\.)?lever\.co)$/);
      if (!host) return null;
      const m = u.pathname.match(/^\/([^/]+)\/([^/?#]+)(?:\/apply)?\/?$/);
      if (!m || m[2].toLowerCase() === 'apply') return null;
      return { apiHost: `api.${host[1]}`, slug: m[1], id: m[2] };
    },
    api: ({ apiHost, slug, id }) => `https://${apiHost}/v0/postings/${slug}/${id}`,
    // Lever's Confidential/Internal Postings feature explicitly excludes some
    // live postings from the public v0/postings API while the direct
    // jobs.lever.co page keeps serving them normally. Real-world repro
    // (2026-08-09): api.lever.co 404s two postings whose jobs.lever.co pages
    // return 200 with the real job title and a working Apply control. A 404
    // here is NOT proof of removal — fall through to Playwright instead.
    api404Authoritative: false,
  },
  {
    id: 'workable',
    // apply.workable.com/{account}/j/{shortcode}[/apply] or /{account}/jobs/view/{shortcode}
    match(u) {
      if (u.hostname !== 'apply.workable.com') return null;
      const m = u.pathname.match(/^\/([^/]+)\/(?:j\/([A-Za-z0-9_-]+)(?:\/apply)?|jobs\/view\/([A-Za-z0-9_-]+))\/?$/);
      if (!m) return null;
      const lower = m[1].toLowerCase();
      if (lower === 'j' || lower === 'api') return null;
      const shortcode = m[2] || m[3];
      if (shortcode.toLowerCase() === 'apply') return null;
      return { account: m[1], shortcode };
    },
    api: ({ account, shortcode }) => `https://apply.workable.com/api/v2/accounts/${account}/jobs/${shortcode}`,
    // Workable's posting pages render client-side, so the browser rung reads a
    // not-yet-painted live posting as nav/footer only (insufficient_content),
    // which used to read as expired, the costly direction: scan --verify wrote
    // that to scan-history as skipped. The v2 JSON endpoint is per-job and needs no
    // browser. Measured live (#5000): 200 with state "published" is the live
    // shape and 404 ("Job not found") is the removed shape, so a 404 is
    // authoritative here and any other readable state stays uncertain.
    async interpret(res) {
      let posting;
      try { posting = await res.json(); } catch { return null; }
      return classifyWorkablePosting(posting);
    },
  },
  {
    id: 'workable-short',
    // apply.workable.com/j/{shortcode}[/apply] is the share link, and it carries no
    // account. Following its own redirect yields /{account}/j/{shortcode},
    // which names the account the v2 endpoint needs (#5000).
    match(u) {
      if (u.hostname !== 'apply.workable.com') return null;
      const m = u.pathname.match(/^\/j\/([A-Za-z0-9_-]+)(?:\/apply)?\/?$/);
      if (!m || m[1].toLowerCase() === 'apply') return null;
      return { shortcode: m[1] };
    },
    api: ({ shortcode }) => `https://apply.workable.com/j/${shortcode}`,
    async followEmbed(res, { shortcode }) {
      if (res.status !== 301 && res.status !== 302) return null;
      let target;
      try { target = new URL(res.headers.get('location'), 'https://apply.workable.com'); }
      catch { return null; }
      if (target.protocol !== 'https:' || target.hostname !== 'apply.workable.com') return null;
      const m = target.pathname.match(/^\/([^/]+)\/j\/([A-Za-z0-9_-]+)\/?$/);
      if (!m || m[2] !== shortcode || !isSafeValue(m[1])) return null;
      return `https://apply.workable.com/api/v2/accounts/${m[1]}/jobs/${m[2]}`;
    },
    async interpret(res) {
      let posting;
      try { posting = await res.json(); } catch { return null; }
      return classifyWorkablePosting(posting);
    },
  },
  {
    id: 'ashby',
    // jobs.ashbyhq.com/{org}/{jobId}[/application]. Ashby's public posting API is
    // ORG-level (the whole job board), not per-job — so `api` maps to the board and
    // `interpret` confirms this {jobId} is still listed. Only {org} reaches the
    // fixed-host URL; {jobId} is used solely to filter the parsed board (SAFE_SEGMENT
    // still validates both).
    match(u) {
      if (atsVendorOf(u.href) !== 'ashby' || u.hostname !== 'jobs.ashbyhq.com') return null;
      const m = u.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/application)?\/?$/);
      return m ? { org: m[1], jobId: m[2] } : null;
    },
    api: ({ org }) => `https://api.ashbyhq.com/posting-api/job-board/${org}`,
    // Ashby's posting-api has a server-side latency floor and rate-limits repeated
    // unauthenticated hits (see providers/ashby.mjs). Give it more room than the ATS
    // default so a slow-but-live board doesn't time out into a Playwright fallback.
    timeoutMs: 20_000,
    // The API is board-level, so a 404 means the board API is off for this org
    // (embed-only boards such as Whatnot, providers/ashby.mjs `ashby.embed`) or
    // the slug is wrong. Neither says THIS posting is gone. A 200 board that
    // does not list the id says nothing conclusive either: an unlisted posting
    // is live behind its direct link (`ashby_api_unlisted`, uncertain).
    api404Authoritative: false,
    // One board answers for every posting under the org, so a caller checking
    // several postings can pass checkLivenessViaApi a `boardCache` and fetch it
    // once (check-liveness.mjs does, per run).
    interpretBoard: (json, { jobId }) => classifyAshbyBoard(json, jobId),
    async interpret(res, { jobId }) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body → inconclusive, let the browser decide
      }
      return classifyAshbyBoard(json, jobId);
    },
  },
  {
    id: 'workday',
    // {tenant}.{shard}.myworkdayjobs.com[/{xx-XX}]/{site}/job/{jobPath...}
    // {shard}.myworkdaysite.com[/{xx-XX}]/recruiting/{tenant}/{site}/job/{jobPath...}
    // Mirrors the tenant/shard/site detection in providers/workday.mjs, but for a
    // single posting rather than the board-wide CXS search endpoint. Workday's
    // per-job CXS endpoint (`/wday/cxs/{tenant}/{site}/job/{jobPath}`) is a
    // genuinely PER-JOB API like Greenhouse/Lever: a live posting returns 200, a
    // missing one returns 404, and a withdrawn posting returns a structured 403,
    // whose body classifyWorkday403 reads.
    //
    // jobPath is intentionally multi-segment (Workday encodes a location slug and
    // a title slug as separate path parts, e.g.
    // "Toronto-ON-CAN/Agentic-AI-Engineer_R260010125") — isSafeValue (not the
    // single-segment SAFE_SEGMENT check other providers use directly) validates
    // it component-by-component.
    match(u) {
      if (atsVendorOf(u.href) !== 'workday') return null;
      const jobs = `${u.hostname}${u.pathname}`.match(
        /^([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)\/job\/(.+?)\/?$/
      );
      if (jobs) {
        const [, tenant, shard, site, jobPath] = jobs;
        return { hostKind: 'jobs', tenant, shard, site, jobPath };
      }
      const siteMatch = `${u.hostname}${u.pathname}`.match(
        /^(wd[\w-]*)\.myworkdaysite\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?recruiting\/([\w-]+)\/([^/?#]+)\/job\/(.+?)\/?$/
      );
      if (!siteMatch) return null;
      const [, shard, tenant, site, jobPath] = siteMatch;
      return { hostKind: 'site', tenant: tenant.toLowerCase(), shard, site, jobPath };
    },
    api: ({ hostKind, tenant, shard, site, jobPath }) => hostKind === 'site'
      ? `https://${shard}.myworkdaysite.com/wday/cxs/${tenant}/${site}/job/${jobPath}`
      // A hyphenated host serves an underscored tenant id (see cxsTenantFromHost).
      : `https://${tenant}.${shard}.myworkdayjobs.com/wday/cxs/${cxsTenantFromHost(tenant)}/${site}/job/${jobPath}`,
    interpretStatuses: [403],
    apiUnavailableUncertain: true,
    async interpret(res) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body (e.g. a WAF HTML interstitial) → inconclusive
      }
      return classifyWorkday403(json);
    },
  },
  {
    id: 'eightfold',
    // Eightfold AI serves employers' career sites from the employer's OWN branded
    // host (careers.qualcomm.com, apply.careers.microsoft.com), with no shared
    // suffix to key on — the reason these postings had no API rung and fell to
    // Playwright, which cannot recognize them either.
    //
    // The per-job endpoint is `/api/apply/v2/jobs/{id}` on the same branded host:
    // 200 for a live posting, 404 `{"message":"Job with ID {id} not found"}` for
    // one that is gone. That is a genuine per-job answer, so a bare 404 is
    // trustworthy here — unlike the embedded-Greenhouse case, nothing about the
    // request is guessed.
    //
    // Callers elsewhere pass `?domain={company}.com`. It is omitted deliberately:
    // the endpoint answers correctly without it, and a WRONG domain returns a 404
    // HTML page — that is, a guessed parameter could manufacture a false expiry.
    // Not sending it removes the guess entirely.
    //
    // Unlike every other provider here, the API host is the posting's own host
    // rather than a fixed vendor host, so it is pinned to an allowlist instead.
    // The path shape `/careers/job/{digits}` is not distinctive enough to prove a
    // site is Eightfold, and fetching whatever host happened to match would give
    // up the fixed-host property the rest of this module relies on. Adding an
    // employer is one line in EIGHTFOLD_HOSTS.
    match(u) {
      const host = u.hostname.toLowerCase();
      if (!EIGHTFOLD_HOSTS.has(host) && !/(^|\.)eightfold\.ai$/.test(host)) return null;
      const m = u.pathname.match(/^\/careers\/job\/(\d+)\/?$/);
      return m ? { host, id: m[1] } : null;
    },
    api: ({ host, id }) => `https://${host}/api/apply/v2/jobs/${id}`,
  },
  {
    id: 'smartrecruiters',
    match(u) {
      if (u.hostname !== 'jobs.smartrecruiters.com') return null;
      const m = u.pathname.match(SR_POSTING_PATH_RE);
      if (!m) return null;
      const id = m[2].includes('-') ? m[2].toLowerCase() : m[2];
      return { company: m[1], id };
    },
    api: ({ company, id }) => `https://api.smartrecruiters.com/v1/companies/${company}/postings/${id}`,
    api404Authoritative: false, // the API also uses 400 for unknown IDs
    // A 200 here is NOT proof of life. SmartRecruiters keeps closed postings
    // addressable and reports their state in the body: `active: false` on a
    // posting that has been taken down, with the 200 unchanged. Two ServiceNow
    // postings the browser rung had correctly called dead came back
    // `smartrecruiters_api_ok` on the status code alone — a false ACTIVE, which
    // leaves a dead job in the queue looking verified.
    //
    // Only an explicit boolean `active` on the posting we asked for decides. A
    // missing field, a different id, or an unreadable body returns null.
    async interpret(res, { id }) {
      let posting;
      try { posting = await res.json(); } catch { return null; }
      const postingId = posting?.id == null ? '' : String(posting.id);
      const postingUuid = posting?.uuid == null ? '' : String(posting.uuid);
      const sameId = id.includes('-')
        ? postingUuid.toLowerCase() === id || postingId.toLowerCase() === id
        : postingId === id;
      if (!sameId || typeof posting.active !== 'boolean') return null;
      return posting.active
        ? { result: 'active', code: 'smartrecruiters_api_active', reason: 'SmartRecruiters marks the posting active' }
        : { result: 'expired', code: 'smartrecruiters_api_inactive', reason: 'SmartRecruiters marks the posting inactive' };
    },
  },
  {
    id: 'zoho-recruit',
    // {tenant}.zohorecruit.<regional tld>/jobs/{portal}/{id}[/{slug}]. Zoho Recruit has no
    // JSON endpoint; the posting page itself embeds the record (see
    // providers/zoho-recruit.mjs), so `api` is that page and `interpret` reads
    // it. Zoho answers 200 for a removed posting too, so liveness comes from
    // the body, never from the status.
    match(u) {
      const host = u.hostname.match(ZOHO_HOST_RE);
      if (!host) return null;
      const m = u.pathname.match(/^\/jobs\/([^/]+)\/(\d+)(?:\/[^/]*)?\/?$/);
      return m ? { tenant: host[1], host: u.hostname, portal: m[1], id: m[2] } : null;
    },
    api: ({ host, portal, id }) => `https://${host}/jobs/${portal}/${id}`,
    accept: 'text/html',
    async interpret(res, { id }) {
      let html;
      try { html = await res.text(); } catch { return null; }
      return classifyZohoPostingPage(html, id);
    },
  },
  {
    id: 'hirehive',
    // <tenant>.hirehive.com/<title-slug>-<shortid> reads the tenant's per-posting
    // v2 API (`job_<shortid>`); /job/<number>[/<title-slug>] reads the v1 API by
    // that number. Both answer 200 with the posting and 404 with a JSON
    // `message`. The posting page says "This job is no longer available." for
    // an unpublished posting, which is the API's "Job is not published"; the
    // other messages ("Job not found", "Company not found", "Job does not match
    // company") do not prove a posting closed, so they stay inconclusive.
    match(u) {
      const tenant = hireHiveTenantOf(u.hostname);
      if (!tenant) return null;
      const host = `${tenant}.hirehive.com`;
      const byNumber = u.pathname.match(/^\/job\/(\d+)(?:\/[^/]*)?\/?$/);
      if (byNumber) return { host, version: 'v1', id: byNumber[1] };
      const bySlug = u.pathname.match(/^\/[^/]*-([A-Za-z0-9]+)\/?$/);
      return bySlug ? { host, version: 'v2', id: `job_${bySlug[1]}` } : null;
    },
    api: ({ host, version, id }) => `https://${host}/api/${version}/jobs/${id}`,
    interpretStatuses: [200, 404],
    api404Authoritative: false,
    async interpret(res, { id }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyHireHivePosting(json, id, res.status);
    },
  },
  {
    id: 'ultipro',
    // {host}/{tenant}/JobBoard/{boardId}/OpportunityDetail?opportunityId={id}, the
    // URL providers/ultipro.mjs writes. Like Zoho Recruit, UKG has no per-posting
    // JSON endpoint: the detail page embeds the record (see providers/ultipro.mjs)
    // and answers 200 for a closed posting too, so `interpret` reads the body.
    //
    // The browser reads a closed posting here as uncertain: it either keeps its
    // page without an Apply control or gets the board's near-empty page, and on
    // 2026-10-28 all 57 closed postings read uncertain. Measured that day on 156
    // postings across 24 tenants, against each board's own listing: 99 listed
    // postings carried an open record, 14 unlisted ones a closed record and 42
    // the empty page's notice; the last, an internal-only posting, stays with
    // the browser.
    match(u) {
      if (!ULTIPRO_HOST_RE.test(u.hostname)) return null;
      const m = u.pathname.match(/^\/([^/]+)\/JobBoard\/([^/]+)\/OpportunityDetail\/?$/);
      const id = u.searchParams.get('opportunityId');
      if (!m || !id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
      // UKG reads the id in any case and answers with the record's own lower-case id.
      return { host: u.hostname, tenant: m[1], boardId: m[2], id: id.toLowerCase() };
    },
    api: ({ host, tenant, boardId, id }) => `https://${host}/${tenant}/JobBoard/${boardId}/OpportunityDetail?opportunityId=${id}`,
    accept: 'text/html',
    async interpret(res, { id }) {
      let html;
      try { html = await res.text(); } catch { return null; }
      return classifyUltiproDetailPage(html, id);
    },
  },
  {
    id: 'atlassian',
    // www.atlassian.com/company/careers/details/{id}, the URL providers/atlassian.mjs
    // writes. The details page answers 200 with the full posting and its Apply
    // button even after the posting has left the jobs list, so neither the
    // status nor the browser can tell. The jobs list page is the source of
    // truth: `api` is that fixed page, and `interpret` checks whether {id} is
    // in it. {id} never reaches the request URL.
    match(u) {
      if (u.hostname !== 'www.atlassian.com') return null;
      const m = u.pathname.match(/^\/company\/careers\/details\/(\d+)\/?$/);
      return m ? { id: m[1] } : null;
    },
    api: () => ATLASSIAN_BOARD_URL,
    accept: 'text/html',
    // The list page is about 2 MB.
    timeoutMs: 20_000,
    // No status of the list page says anything about this posting, and the
    // browser fallback would read the details page as live. A failing list
    // page is therefore uncertain: 404/410 and 403 here, 429 and 5xx through
    // `apiUnavailableUncertain`, a failed request (network, timeout, redirect)
    // through `transportErrorUncertain`.
    interpretStatuses: [200, 403, 404, 410],
    apiUnavailableUncertain: true,
    transportErrorUncertain: true,
    async interpret(res, { id }) {
      if (res.status !== 200) {
        return { result: 'uncertain', code: 'atlassian_api_unavailable', reason: `Atlassian jobs list page answered ${res.status} — inconclusive, retry later` };
      }
      let html;
      try { html = await res.text(); } catch { html = undefined; }
      return classifyAtlassianBoard(html, id);
    },
  },
  {
    id: 'hibob',
    // {tenant}.careers.hibob.com/jobs/{uuid}[/apply], the URL providers/hibob.mjs
    // writes. The posting page reads only this per-posting endpoint and, when
    // it answers 404, shows "No job openings match this URL" in place of the
    // posting, and a 200 is a live posting. A label with no careers site answers
    // 404 with the same body on its board endpoint too, so a 404 closes the
    // posting only when the tenant's board answers 200; otherwise it stays
    // inconclusive. The `companyidentifier` header names the tenant; without it,
    // or for a label that is not a tenant, the answer is 401, also inconclusive.
    match(u) {
      const tenant = resolveHibobTenant(u.href);
      if (!tenant) return null;
      const m = u.pathname.match(/^\/jobs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/apply)?\/?$/i);
      return m ? { tenant, jobId: m[1] } : null;
    },
    api: ({ tenant, jobId }) => `https://${tenant}.careers.hibob.com/api/job-ad/${jobId}/application-form`,
    headers: ({ tenant }) => ({ companyidentifier: tenant }),
    interpretStatuses: [404],
    api404Authoritative: false,
    async interpret(res, { tenant }, signal) {
      await res.body?.cancel().catch(() => {});
      const board = await fetch(`https://${tenant}.careers.hibob.com/api/job-ad`, {
        headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json', companyidentifier: tenant },
        redirect: 'error',
        signal,
      });
      await board.body?.cancel().catch(() => {});
      return board.status === 200
        ? { result: 'expired', code: 'hibob_api_gone', reason: 'HiBob answers 404 for the posting while the tenant board answers 200' }
        : null;
    },
  },
  {
    id: 'weworkremotely',
    match(u) {
      if (u.hostname !== 'weworkremotely.com' || !/^\/remote-jobs\/[^/]+\/?$/.test(u.pathname)) return null;
      return { slug: u.pathname.split('/')[2] };
    },
    api: () => 'https://weworkremotely.com/remote-jobs.rss',
    accept: 'application/rss+xml',
    api404Authoritative: false,
    async interpret(res, { slug }) {
      let feed;
      try { feed = await res.text(); } catch { return null; }
      if (!/<rss\b/i.test(feed)) return null;
      const listed = parseWwrFeed(feed).some((job) => new URL(job.url).pathname.replace(/\/$/, '') === `/remote-jobs/${slug}`);
      return listed
        ? { result: 'active', code: 'weworkremotely_feed_listed', reason: 'Posting is listed in the current RSS feed' }
        : null; // feed is bounded; absence cannot prove expiry
    },
  },
  {
    id: 'linkedin',
    // linkedin.com/jobs/view/{id} · .../jobs/view/{title-slug}-{id} · any page that
    // carries the posting in ?currentJobId= (search and collection views).
    //
    // LinkedIn had no rung here, so every LinkedIn URL fell through to Playwright —
    // where /jobs/view/{id} redirects to a generic search page and no verdict can be
    // trusted. The guest endpoint below returns the rendered posting as HTML with no
    // auth and no browser, and it answers 200 for closed postings as well as live
    // ones, so liveness has to come from the body (`interpret`), never from the
    // status code alone.
    match(u) {
      const id = linkedInJobId(u);
      return id ? { id } : null;
    },
    api: ({ id }) => linkedInGuestUrl(id),
    // The endpoint is unauthenticated and rate-limited. Space our calls; the
    // interval sits on the provider so it holds for every caller rather than only
    // the loop in check-liveness.mjs.
    throttleMs: 3_500,
    // We parse HTML here, so ask for it. The endpoint also serves HTML under an
    // application/json Accept, but a request that misdescribes what it wants is one
    // content-negotiation change away from breaking silently.
    accept: 'text/html',
    async interpret(res) {
      let html;
      try {
        html = await res.text();
      } catch {
        return null; // unreadable body → inconclusive, let the browser decide
      }
      return classifyLinkedInPosting(html);
    },
  },
  {
    id: 'arbeitsagentur',
    // www.arbeitsagentur.de/jobsuche/jobdetail/{refnr} — the outgoing URL shape
    // providers/arbeitsagentur.mjs builds. The per-job endpoint is
    // /pc/v4/jobdetails/{base64url(refnr)} with the same public client key the
    // v6 search uses. #2494's 404s hit the v4/v5 SEARCH endpoints; this v4
    // DETAIL endpoint still answers (probed 2026-08-28: 200 JSON for ten live
    // refnrs sampled from a fresh v6 search, 404 STELLENANGEBOT_NICHT_GEFUNDEN
    // for an unknown one, and every v5/v6 detail variant 403s this key), so a
    // genuine per-job answer: a 200 naming the requested refnr is proof of life,
    // and a 404 is trusted only with the posting-level code (interpretGone).
    //
    // base64url, not standard base64 — "+" and "/" would break the path
    // segment — and its output alphabet [A-Za-z0-9_-] satisfies SAFE_SEGMENT by
    // construction, so the refnr itself (which may carry "_", e.g. partner
    // refnr 12265-346369_JB5232982-S) never reaches the URL raw.
    match(u) {
      if (u.hostname !== 'www.arbeitsagentur.de') return null;
      const m = u.pathname.match(/^\/jobsuche\/jobdetail\/([^/]+)\/?$/);
      if (!m) return null;
      // The path holds the refnr encoded once, except a slash, which is encoded
      // once or twice (%2F or %252F). Decoding once keeps a literal percent sign
      // and leaves only a twice-encoded slash still encoded.
      let refnr;
      try {
        refnr = decodeURIComponent(m[1]).replace(PATH_BREAKING_CHAR_ENCODED_ONCE_RE, PATH_BREAKING_CHAR);
      } catch {
        return null; // malformed percent-encoding → not a refnr we can claim
      }
      return refnr ? { refnrBase64: Buffer.from(refnr).toString('base64url') } : null;
    },
    api: ({ refnrBase64 }) => `https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v4/jobdetails/${refnrBase64}`,
    headers: { 'X-API-Key': 'jobboerse-jobsuche' }, // the endpoint 403s without it
    async interpret(res, { refnrBase64 }) {
      // A 200 describing a different posting proves nothing about this one.
      let posting;
      try { posting = await res.json(); } catch { return null; }
      return posting?.referenznummer === Buffer.from(refnrBase64, 'base64url').toString() && posting?.stellenangebotsTitel
        ? { result: 'active', code: 'arbeitsagentur_api_active', reason: 'Arbeitsagentur returns the matching job detail' }
        : null;
    },
    async interpretGone(res) {
      // This route died wholesale once (#2494). A posting-level 404 carries
      // messages[].code STELLENANGEBOT_NICHT_GEFUNDEN in its body; a
      // route-level 404 would not — so only the former is trusted as removal,
      // and a dead route degrades to the browser rung instead of mass-expiring
      // every German posting.
      let body;
      try {
        body = await res.text();
      } catch {
        return null; // unreadable body → inconclusive, let the browser decide
      }
      if (!body.includes('STELLENANGEBOT_NICHT_GEFUNDEN')) return null;
      return {
        result: 'expired',
        code: 'arbeitsagentur_api_gone',
        reason: 'jobdetails 404 STELLENANGEBOT_NICHT_GEFUNDEN — posting removed',
      };
    },
  },
  {
    id: 'jobtech',
    // arbetsformedlingen.se/platsbanken/annonser/{id} — exactly the URL shape
    // providers/jobtech.mjs builds from the ad id (it never trusts webpage_url).
    // GET /ad/{id} on the JobSearch API is zero-auth and genuinely per-ad, and
    // it answers removals with a 200 TOMBSTONE (removed: true, removed_date
    // set, headline null — probed minutes after a real removal) long before an
    // ad is purged to a true 404 — so liveness comes from the body, not the
    // status code alone.
    match(u) {
      if (u.hostname !== 'arbetsformedlingen.se' && u.hostname !== 'www.arbetsformedlingen.se') return null;
      const m = u.pathname.match(/^\/platsbanken\/annonser\/(\d+)\/?$/);
      return m ? { id: m[1] } : null;
    },
    api: ({ id }) => `https://jobsearch.api.jobtechdev.se/ad/${id}`,
    // The gateway is slow on healthy days (the sibling /search endpoint took
    // 12.3s for a five-hit page; providers/jobtech.mjs budgets 25s). /ad is
    // lighter, but the 8s ATS default would time out live ads into the browser
    // rung for no reason.
    timeoutMs: 15_000,
    async interpret(res) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body → inconclusive, let the browser decide
      }
      if (json?.removed === true) {
        return {
          result: 'expired',
          code: 'jobtech_removed_tombstone',
          reason: 'JobTech serves the ad as a removed:true tombstone — ad withdrawn',
        };
      }
      if (json?.removed === false || (json?.removed === undefined && json?.headline)) {
        return { result: 'active', code: 'jobtech_api_ok', reason: 'JobTech serves the ad without a removal mark (live)' };
      }
      return null; // neither shape → unrecognized payload, let the browser decide
    },
    async interpretGone(res) {
      // Two 404 shapes with opposite meanings: a posting-level 404 says
      // 'Ad not found' in its body; a route/gateway-level 404 has a different
      // shape ({tracking_id, cause: {...}}, captured live from a bogus path)
      // with no such marker. Trusting the latter would mass-expire every
      // Swedish posting the day the route breaks — same #2494 reasoning as the
      // arbeitsagentur rung above.
      let body;
      try {
        body = await res.text();
      } catch {
        return null;
      }
      if (!body.includes('Ad not found')) return null;
      return { result: 'expired', code: 'jobtech_api_gone', reason: "JobSearch 404 'Ad not found' — ad purged" };
    },
  },
  {
    id: 'francetravail',
    // candidat.francetravail.fr/offres/recherche/detail/{id} — exactly the
    // fallback URL shape providers/francetravail.mjs emits. Partner-origin
    // offers live on partner hosts and never match here — this API cannot
    // attest those pages, so it never claims them.
    //
    // DOCUMENTED-ONLY rung (never exercised with real credentials): response
    // semantics come from the official OpenAPI spec (api id 84). The spec's
    // gone signal is 204 — "L'offre n'existe pas" — and a 404 is UNDOCUMENTED
    // for this endpoint, so it stays inconclusive (api404Authoritative: false)
    // rather than expiring on a status the contract never defined.
    match(u) {
      if (u.hostname !== 'candidat.francetravail.fr') return null;
      const m = u.pathname.match(/^\/offres\/recherche\/detail\/([A-Za-z0-9]+)$/);
      return m ? { id: m[1] } : null;
    },
    api: ({ id }) => `https://api.francetravail.io/partenaire/offresdemploi/v2/offres/${id}`,
    headers: francetravailHeaders, // OAuth bearer, resolved per run; null (creds absent) skips the rung
    throttleMs: 150, // documented limit is 10 calls/s — stay well under it
    api404Authoritative: false,
    async interpret(res, { id }) {
      let json;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (json && String(json.id ?? '') === id) {
        return { result: 'active', code: 'francetravail_api_ok', reason: 'France Travail API returns the offer (live)' };
      }
      // A 200 whose body is unreadable or names a different offer proves
      // nothing in either direction — never gone, never live.
      return {
        result: 'uncertain',
        code: 'francetravail_api_unrecognized',
        reason: 'France Travail 200 without a matching offer id — unrecognized payload',
      };
    },
    async interpretOther(res) {
      if (res.status === 401 || res.status === 403) {
        // Credential outage (live-verified to arrive with an empty body), not
        // evidence about this offer. Poison the batch's token so the sweep
        // stops hammering the API with a dead bearer; every France Travail URL
        // degrades to the browser rung instead.
        ftCredsBroken = true;
        ftTokenPromise = null;
        return null;
      }
      if (res.status !== 204) return null; // 400/5xx/anything else → inconclusive
      let body = '';
      try {
        body = await res.text();
      } catch {
        return null;
      }
      if (body !== '') return null; // a 204 with a body is not the documented gone shape
      return {
        result: 'expired',
        code: 'francetravail_api_gone',
        reason: 'France Travail 204 — the spec\'s "L\'offre n\'existe pas" (offer gone)',
      };
    },
  },
  {
    id: 'usajobs',
    // www.usajobs.gov/job/{controlNumber} — the public posting page, NOT the
    // search API: the authenticated Position Search API has no per-control-
    // number lookup at all (and historicjoa 400s one), so search-absence could
    // never be authoritative, while the page itself answers per job with no
    // key. Closed announcements keep serving 200 indefinitely with a
    // server-rendered closed marker, so liveness comes from the body; a 404
    // means removed/never-existed.
    match(u) {
      if (u.hostname !== 'www.usajobs.gov' && u.hostname !== 'usajobs.gov') return null;
      const m = u.pathname.match(/^\/job\/(\d+)\/?$/)
        // Legacy PositionURI form; it 301s to /job/{cn}, and redirects are
        // refused module-wide, so normalize instead of following.
        || u.pathname.match(/^\/GetJob\/ViewDetails\/(\d+)/i);
      return m ? { id: m[1] } : null;
    },
    api: ({ id }) => `https://www.usajobs.gov/job/${id}`,
    accept: 'text/html',
    // The Akamai edge 403s non-browser UAs ('Access Denied' HTML) before the
    // origin is ever reached; the browser-like UA clears it. A 403 that still
    // arrives is the edge talking, not the posting — the default null for
    // unclaimed statuses already keeps it inconclusive.
    headers: { 'user-agent': BROWSER_LIKE_USER_AGENT },
    async interpret(res) {
      let html;
      try {
        html = await res.text();
      } catch {
        return null; // unreadable body → inconclusive, let the browser decide
      }
      if (typeof html !== 'string' || html.length === 0) return null;
      if (html.includes('This job announcement has closed') || /"ClockDisplay"\s*:\s*"JobClosed"/.test(html)) {
        return {
          result: 'expired',
          code: 'usajobs_page_closed',
          reason: 'USAJOBS shows "This job announcement has closed" — announcement closed',
        };
      }
      return { result: 'active', code: 'usajobs_page_ok', reason: 'USAJOBS serves the announcement with no closed marker (live)' };
    },
    async interpretGone() {
      // The 404 for an unknown control number is BARE — no posting-level body
      // marker exists to demand — so a broken /job route would mass-404 every
      // federal posting. Mitigate like the greenhouse_embed rung: confirm the
      // route still answers 200 for a sentinel announcement before trusting
      // this 404 as posting-level.
      if (!(await usajobsRouteAlive())) return null;
      return {
        result: 'expired',
        code: 'usajobs_page_gone',
        reason: 'USAJOBS 404 with the /job route confirmed healthy — announcement removed',
      };
    },
  },
  {
    id: 'nav',
    // arbeidsplassen.nav.no/stillinger/stilling/{uuid} — exactly the URL shape
    // providers/nav.mjs emits. The feed's per-entry endpoint answers with the
    // ad's lifecycle status, and it RETAINS INACTIVE entries for years — a
    // genuinely dead ad presents as 200/INACTIVE, so a 404 (empty body) more
    // likely means a mangled uuid than a removal. The 404 therefore stays
    // inconclusive (api404Authoritative: false); the body decides.
    match(u) {
      if (u.hostname !== 'arbeidsplassen.nav.no') return null;
      const m = u.pathname.match(
        /^\/stillinger\/stilling\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/
      );
      return m ? { uuid: m[1] } : null;
    },
    api: ({ uuid }) => `https://pam-stilling-feed.nav.no/api/v1/feedentry/${uuid}`,
    headers: navHeaders, // rotating public JWT, fetched per run; null (token outage) skips the rung
    api404Authoritative: false,
    async interpret(res) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body → inconclusive, let the browser decide
      }
      if (json?.status === 'INACTIVE') {
        return { result: 'expired', code: 'nav_feedentry_inactive', reason: 'Nav feed entry is INACTIVE — ad withdrawn/expired' };
      }
      if (json?.status === 'ACTIVE') {
        return { result: 'active', code: 'nav_feedentry_active', reason: 'Nav feed entry is ACTIVE (live)' };
      }
      return null; // unrecognized payload → browser decides
    },
    async interpretOther(res) {
      // 401 = the public token rotated mid-run (or the fetch raced a rotation)
      // — not a verdict on the ad. Drop the cached token so the next Nav URL
      // fetches a fresh one instead of riding the dead JWT all sweep.
      if (res.status === 401) navTokenPromise = null;
      return null;
    },
  },
  {
    id: 'nofluffjobs',
    // nofluffjobs.com/pl/job/{slug}, the URL providers/nofluffjobs.mjs writes, and
    // the same posting under /job/{slug} or another language prefix.
    //
    // The browser reads this board backwards (#4832). A live posting puts "Aplikuj"
    // inside a <header> (the posting's own apply block), which the control walk
    // skips as page chrome: 40 of 40 live postings read no_apply_control on
    // 2026-10-18. A closed posting answers 200 and then moves to a search page
    // (/pl/?criteria=...), where an "APLIKUJ ›" promo link reads as an Apply
    // control: 42 of 59 closed postings read active. The board's public
    // per-posting API needs no browser and says which it is.
    match(u) {
      if (u.hostname !== 'nofluffjobs.com' && u.hostname !== 'www.nofluffjobs.com') return null;
      const m = u.pathname.match(/^\/(?:[a-z]{2}\/)?job\/([A-Za-z0-9-]+)\/?$/);
      return m ? { slug: m[1] } : null;
    },
    api: ({ slug }) => `https://nofluffjobs.com/api/posting/${slug}`,
    // Measured 2026-10-18: a live posting answers 200 with status "PUBLISHED", a
    // closed one 200 with status "EXPIRED" (and expiredBeforeDays), and a slug the
    // board does not have 404 {"status":"DOES_NOT_EXIST"}. The 404 body is read
    // too, so only that answer closes a posting, which scan --verify records for
    // good: a 404 saying anything else falls back to the browser.
    interpretStatuses: [200, 404],
    async interpret(res) {
      let posting;
      try { posting = await res.json(); } catch { return null; }
      return classifyNoFluffJobsPosting(posting, res.status);
    },
  },
  {
    id: 'tencent',
    // careers.tencent.com/jobdesc.html?postId={id}, the URL providers/tencent.mjs
    // writes. It usually copies the API's own PostURL, which is plain http (1,920
    // of 2,250 postings on 2026-10-18). The API host is fixed, so the page's
    // scheme is accepted, as for greenhouse-embedded.
    //
    // The browser reads this board wrong both ways (#4832): a live posting's
    // 申请岗位 is not an Apply label it knows (no_apply_control, dropped by
    // scan --verify), and a closed posting moves to /404.html served with a 200
    // (uncertain, kept by scan --verify). The per-posting endpoint the page
    // itself calls tells the two apart.
    acceptsHttp: true,
    match(u) {
      if (u.hostname !== 'careers.tencent.com' || u.pathname !== '/jobdesc.html') return null;
      const id = u.searchParams.get('postId');
      return id && /^\d+$/.test(id) ? { id } : null;
    },
    api: ({ id }) => `https://careers.tencent.com/tencentcareer/api/post/ByPostId?postId=${id}&language=zh-cn`,
    // Measured 2026-10-18: a live posting answers 200 {"Code":200,"Data":{…}},
    // a closed one HTTP 500 {"Code":500,"Data":"E1005"}.
    interpretStatuses: [200, 500],
    api404Authoritative: false, // a closed posting has its own answer
    throttleMs: 1_000,
    async interpret(res, { id }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyTencentPost(json, id);
    },
  },
  {
    id: 'gem',
    // jobs.gem.com/{boardId}/{extId}, the URL providers/gem.mjs writes. The page
    // is a client-rendered shell: its HTML has no description, and the posting
    // arrives from this GraphQL batch endpoint after load, often after a
    // headless read has already called the page idle. A removed posting answers
    // 200 with a null posting, never a 404.
    match(u) {
      if (u.hostname !== 'jobs.gem.com') return null;
      const [boardId, extId, ...rest] = u.pathname.split('/').filter(Boolean);
      return boardId && extId && !rest.length ? { boardId, extId } : null;
    },
    api: () => GEM_API_URL,
    method: 'POST',
    headers: { 'content-type': 'application/json', batch: 'true' },
    body: ({ boardId, extId }) => JSON.stringify([
      { operationName: 'ExternalJobPostingQuery', variables: { boardId, extId }, query: GEM_JOB_QUERY },
    ]),
    api404Authoritative: false,
    async interpret(res, { extId }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyGemPosting(json, extId);
    },
  },
  {
    id: 'meituan',
    // zhaopin.meituan.com/web/position/detail?jobUnionId={id}, the URL
    // providers/meituan.mjs writes. The browser misses a live posting's 立即申请
    // (no_apply_control, dropped by scan --verify), and a closed posting's page
    // keeps the same button (#4832), so no Apply label can tell the two apart.
    // The getJobDetail endpoint the page calls can, and it only answers a POST
    // (a GET gets status 0 "请求方式不正确！").
    match(u) {
      if (u.hostname !== 'zhaopin.meituan.com' || u.pathname !== '/web/position/detail') return null;
      const id = u.searchParams.get('jobUnionId');
      return id && /^\d+$/.test(id) ? { id } : null;
    },
    api: () => 'https://zhaopin.meituan.com/api/official/job/getJobDetail',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: ({ id }) => JSON.stringify({ jobUnionId: id, jobShareType: '1' }),
    api404Authoritative: false, // a closed posting has its own answer, a 200
    throttleMs: 1_000,
    async interpret(res, { id }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyMeituanJob(json, id);
    },
  },
  {
    id: 'alibaba',
    // talent.alibaba.com/off-campus/position-detail?positionId={id}, the URL
    // providers/alibaba.mjs writes. The site does not deep-link (#2055): that
    // page lands on the home page for any posting, so the browser rung cannot
    // tell a live posting from a closed one and only this rung can.
    match(u) {
      if (u.hostname !== 'talent.alibaba.com' || u.pathname !== '/off-campus/position-detail') return null;
      const id = u.searchParams.get('positionId');
      // The id goes out as a JSON number, as the site sends it; up to 15
      // digits it converts exactly.
      return id && /^\d{1,15}$/.test(id) ? { id } : null;
    },
    api: () => 'https://talent.alibaba.com/position/detail',
    method: 'POST',
    // The stateless double-submit check providers/alibaba.mjs passes with a
    // fresh UUID per run: any matching cookie and header are accepted (this
    // constant measured 2026-10-18), so it needs no pre-request. Without the
    // pair the endpoint answers 403, and a GET 405.
    headers: { 'content-type': 'application/json', cookie: 'XSRF-TOKEN=career-ops', 'x-xsrf-token': 'career-ops' },
    body: ({ id }) => JSON.stringify({ id: Number(id), channel: 'group_official_site' }),
    api404Authoritative: false, // a closed posting has its own answer, a 200
    throttleMs: 1_000,
    async interpret(res, { id }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyAlibabaPosition(json, id);
    },
  },
  {
    id: 'vdab',
    // www.vdab.be/vindeenjob/vacatures/{id}, the URL providers/vdab.mjs writes;
    // older links add a title slug after the id.
    //
    // A closed vacancy keeps its page and its "Solliciteer nu" button, and only
    // a banner says it is closed, "Deze vacature is niet meer gepubliceerd"
    // (#5244). The browser reads the page while it renders: on 2026-10-22 it
    // read 13 of 87 loads of unpublished vacancies active (the button rendered
    // before the banner) and 5 no_apply_control, as it did 2 of 40 loads of
    // published ones. The detail endpoint the page itself calls has no render
    // to wait for.
    match(u) {
      if (u.hostname !== 'www.vdab.be' && u.hostname !== 'vdab.be') return null;
      const m = u.pathname.match(/^\/vindeenjob\/vacatures\/(\d+)(?:\/[^/]+)?\/?$/);
      return m ? { id: m[1] } : null;
    },
    api: ({ id }) => `https://www.vdab.be/rest/vindeenjob/v4/vacatures/${id}?preview=false`,
    // Without the key the endpoint answers 403, which falls back to the browser,
    // so a rotated key costs this rung, not the check.
    headers: { 'vej-key-monitor': VEJ_KEY_MONITOR },
    // Measured 2026-10-22: a published vacancy answers 200 with gepubliceerd
    // true, an unpublished one 200 with gepubliceerd false and a status, and an
    // id VDAB never had 404 {"code":"NOT_FOUND"}. The 404 body is read too, so
    // a 404 saying anything else falls back to the browser instead of closing
    // the vacancy for good, and so does a 410, which VDAB never answered.
    interpretStatuses: [200, 404],
    api404Authoritative: false,
    async interpret(res, { id }) {
      let json;
      try { json = await res.json(); } catch { return null; }
      return classifyVdabVacancy(json, id, res.status);
    },
  },
];

// ── Government-channel rung prerequisites ────────────────────────────────────
// France Travail and Nav gate their per-job endpoints on a runtime credential
// (an OAuth token, a rotating public JWT). Each helper resolves the request
// headers at most once per process and returns null when the prerequisite is
// missing — checkLivenessViaApi turns that null into a clean rung skip
// (browser fallback), never a throw and never a per-job warning.

let ftTokenPromise = null; // one token fetch per run; failure paths clear it so the next offer retries
let ftCredsBroken = false; // a deterministic credential failure degrades the whole batch, not one offer

async function francetravailHeaders() {
  if (ftCredsBroken) return null;
  // Lazy import: the provider module rides providers/_http.mjs side effects,
  // same reason the full-list section below defers its imports.
  const { readCredentials } = await import('./providers/francetravail.mjs');
  const creds = readCredentials();
  if (!creds) return null; // credentials absent → skip silently, never warn per-offer
  ftTokenPromise ??= (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch('https://entreprise.francetravail.fr/connexion/oauth2/access_token?realm=%2Fpartenaire', {
        method: 'POST',
        headers: {
          'user-agent': DEFAULT_USER_AGENT,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
          scope: 'api_offresdemploiv2 o2dsoffre',
        }).toString(),
        redirect: 'error',
        signal: controller.signal,
      });
      // 400 is the endpoint's answer for bad credentials as well as malformed
      // requests (live-verified: invalid_client arrives as HTTP 400) —
      // deterministic, so retrying the same creds cannot succeed. Anything
      // else non-200 may be transient; the null-token cleanup below un-caches
      // it so the next offer retries.
      if (res.status === 400) ftCredsBroken = true;
      if (res.status !== 200) return '';
      const json = await res.json();
      return typeof json?.access_token === 'string' ? json.access_token : '';
    } catch {
      return ''; // network/timeout → no token this attempt
    } finally {
      clearTimeout(timer);
    }
  })();
  const token = await ftTokenPromise;
  if (!token) ftTokenPromise = null; // transient failure → let the next offer retry
  return token ? { authorization: `Bearer ${token}` } : null;
}

let navTokenPromise = null; // one token fetch per run; the nav 401 path above clears it

async function navHeaders() {
  navTokenPromise ??= (async () => {
    const { extractPublicToken } = await import('./providers/nav.mjs');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch('https://pam-stilling-feed.nav.no/api/publicToken', {
        method: 'GET',
        headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'text/plain' },
        redirect: 'error',
        signal: controller.signal,
      });
      if (res.status !== 200) return '';
      // The body is a prefix line plus the JWT; '' when no JWT is found.
      // Rotates ~every 35 days — fetched per run, NEVER hard-coded.
      return extractPublicToken(await res.text());
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  })();
  const token = await navTokenPromise;
  if (!token) navTokenPromise = null; // transient failure → let the next URL retry
  return token ? { authorization: `Bearer ${token}` } : null;
}

// USAJOBS route-health sentinel: an announcement that closed in 2020 and that
// USAJOBS serves 200 indefinitely (closed postings never 404 there — they show
// the closed marker instead). If the sentinel answers 200, the /job route
// works, so a 404 elsewhere is about THAT control number. Success is cached
// for the run; failure is not, so a transient edge hiccup costs a re-probe on
// the next 404 instead of condemning the whole sweep's 404s to the browser.
const USAJOBS_SENTINEL = 'https://www.usajobs.gov/job/309472900';
let usajobsRoutePromise = null;

async function usajobsRouteAlive() {
  usajobsRoutePromise ??= (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(USAJOBS_SENTINEL, {
        method: 'GET',
        headers: { 'user-agent': BROWSER_LIKE_USER_AGENT, accept: 'text/html' },
        redirect: 'error',
        signal: controller.signal,
      });
      return res.status === 200;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  })();
  const ok = await usajobsRoutePromise;
  if (!ok) usajobsRoutePromise = null;
  return ok;
}

// Branded hosts served by Eightfold AI. See the `eightfold` provider above for
// why this is an allowlist and not a pattern.
const EIGHTFOLD_HOSTS = new Set([
  'apply.careers.microsoft.com',
  'careers.qualcomm.com',
]);
// LinkedIn renders a closed posting with an explicit banner
// (`<figcaption class="closed-job__flavor--closed">No longer accepting
// applications</figcaption>`) and drops the apply control. A live posting shows one
// of two apply controls: the on-site button, or the off-site sign-in modal.
const LINKEDIN_CLOSED_MARKER = /No longer accepting applications/i;
const LINKEDIN_APPLY_CONTROL = /public_jobs_apply-link-onsite|job-details-topcard-apply-modal/;

/**
 * Decide liveness for one LinkedIn posting from its guest-endpoint HTML.
 * Pure + deterministic (no I/O), mirroring classifyLiveness in liveness-core.mjs.
 *
 * The two signals are read independently and must agree before this concludes
 * anything. A body carrying the closed banner AND an apply control, or neither, is
 * a page we do not recognise — a layout change, a partial render, an interstitial —
 * and it returns `uncertain` rather than picking the likelier answer.
 *
 * The asymmetry is deliberate and is the whole reason for the two-signal rule, and
 * it is this module's CONSERVATIVE BY DESIGN rule applied to a body read rather than
 * a status code: a wrong `expired` costs the user a real job they never see again,
 * while a wrong `uncertain` costs one re-check on the next sweep.
 *
 * @param {any} html - the guest endpoint's response body
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 *   null = nothing to read (empty or non-string body) → caller falls back.
 */
export function classifyLinkedInPosting(html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  const closed = LINKEDIN_CLOSED_MARKER.test(html);
  const apply = LINKEDIN_APPLY_CONTROL.test(html);
  if (closed && !apply) {
    return {
      result: 'expired',
      code: 'linkedin_closed_marker',
      reason: 'LinkedIn shows "No longer accepting applications" and no apply control',
    };
  }
  if (apply && !closed) {
    return {
      result: 'active',
      code: 'linkedin_apply_control',
      reason: 'LinkedIn shows an apply control and no closure banner (live)',
    };
  }
  return {
    result: 'uncertain',
    code: 'linkedin_signals_disagree',
    reason: closed
      ? 'LinkedIn shows both a closure banner and an apply control — unrecognised page'
      : 'LinkedIn shows neither a closure banner nor an apply control — unrecognised page',
  };
}

// Reserved send times per provider, so back-to-back callers queue behind each
// other instead of all reading the same "last request" timestamp and firing
// together.
const nextRequestAt = new Map();

/**
 * Wait until this provider's next request slot, then reserve the one after it.
 *
 * @param {string} providerId
 * @param {number} [intervalMs] - minimum spacing; falsy means no throttling
 * @returns {Promise<number>} milliseconds actually waited
 */
export async function throttleProviderRequest(providerId, intervalMs) {
  if (!intervalMs) return 0;
  const now = Date.now();
  const earliest = Math.max(now, nextRequestAt.get(providerId) ?? 0);
  nextRequestAt.set(providerId, earliest + intervalMs);
  const wait = earliest - now;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return wait;
}

/**
 * Decide liveness for one Ashby posting from its org's job-board API payload.
 * Pure + deterministic (no I/O), mirroring classifyLiveness in liveness-core.mjs.
 *
 * A present, listed posting → active. A posting the board does not list, absent
 * or explicitly `isListed: false`, → uncertain: Ashby keeps an unlisted posting
 * live behind its direct link, so absence from the public board is not proof it
 * closed, and an `expired` here let `check-liveness --discard-expired --apply`
 * discard a live tracker row. An unexpected shape → null (inconclusive), so a
 * future API change degrades to a Playwright fallback rather than a false
 * "expired".
 *
 * @param {any} json - parsed job-board response, expected shape `{ jobs: [...] }`
 * @param {string} jobId - the {jobId} from jobs.ashbyhq.com/{org}/{jobId}
 * @returns {{ result: 'active' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyAshbyBoard(json, jobId) {
  if (!json || !Array.isArray(json.jobs)) return null; // unexpected shape → fall back
  const target = String(jobId).toLowerCase();
  const job = json.jobs.find((j) => typeof j?.id === 'string' && j.id.toLowerCase() === target);
  if (job && job.isListed !== false) {
    return { result: 'active', code: 'ashby_api_ok', reason: 'Ashby posting is listed on the board (live)' };
  }
  return { result: 'uncertain', code: 'ashby_api_unlisted', reason: 'Ashby posting not listed on the public board (removed, or unlisted but live)' };
}

// A Greenhouse-embedded careers page — coinbase.com/careers/positions/N?gh_jid=N,
// pinterestcareers.com/jobs/?gh_jid=N — carries the job id but not the board
// token, so resolveAtsApi (URL-only by design, and SSRF-tight) cannot map it.
// portals.yml already names every board this pipeline scans; match the host
// against those tokens rather than guessing one from the domain.
let GH_BOARDS = null;
function ghBoards() {
  if (GH_BOARDS) return GH_BOARDS;
  const portals = process.env.CAREER_OPS_PORTALS || join(getCareerOpsRoot(), 'portals.yml');
  const text = existsSync(portals) ? readFileSync(portals, 'utf-8') : '';
  GH_BOARDS = [...new Set([...text.matchAll(/boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9-]+)\//gi)]
    .map(m => m[1].toLowerCase()))];
  return GH_BOARDS;
}

export function greenhouseEmbed(rawUrl, boards = ghBoards()) {
  let u;
  try { u = new URL(rawUrl); } catch { return null; }
  const id = u.searchParams.get('gh_jid');
  if (!id || !/^[0-9]+$/.test(id)) return null;
  const host = u.hostname.toLowerCase();
  const board = boards.find(b => host.includes(b));
  return board ? `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}` : null;
}

/**
 * Decide liveness for one Workable posting from its v2 endpoint JSON.
 * Pure + deterministic (no I/O), mirroring classifyLiveness in liveness-core.mjs.
 *
 * The live shape measured against a real posting is `state: "published"` (#5000);
 * every other readable state stays `uncertain` rather than expired, because the
 * endpoint is authoritative in the removed direction through its 404 alone, and a
 * state this rung does not recognise is exactly the case the browser rung cannot
 * improve on: Workable pages render client-side, so the fallback would call a live
 * posting expired. An unreadable body returns null so a future API change degrades
 * to the browser rung rather than to a verdict.
 *
 * @param {any} posting - the parsed v2 endpoint response
 * @returns {{ result: 'active' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyWorkablePosting(posting) {
  if (!posting || typeof posting !== 'object') return null;
  if (posting.state === 'published') {
    return { result: 'active', code: 'workable_api_published', reason: 'Workable reports the posting published (live)' };
  }
  return {
    result: 'uncertain',
    code: 'workable_state_unrecognised',
    reason: `Workable reports state ${String(posting.state)}; not a verdict this rung can make`,
  };
}

/**
 * Decide liveness for one No Fluff Jobs posting from its /api/posting/{slug} answer.
 * Pure + deterministic (no I/O), mirroring classifyWorkablePosting.
 *
 * "PUBLISHED" is live and "EXPIRED" is the board's own word for closed; on a 404,
 * only "DOES_NOT_EXIST" says the posting is gone. Any other status on a 200 is one
 * this rung has not seen, so it stays uncertain rather than falling to the
 * browser, which reads most closed postings on this board as active. A body with
 * no status, and a 404 saying anything else, return null so a future API change
 * degrades to the browser rung rather than to a verdict.
 *
 * @param {any} posting - the parsed per-posting API response
 * @param {number} [httpStatus=200] - the response's HTTP status (200 or 404)
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyNoFluffJobsPosting(posting, httpStatus = 200) {
  if (!posting || typeof posting !== 'object' || typeof posting.status !== 'string' || !posting.status) return null;
  if (httpStatus === 404) {
    return posting.status === 'DOES_NOT_EXIST'
      ? { result: 'expired', code: 'nofluffjobs_api_gone', reason: 'No Fluff Jobs has no posting under this slug (404 DOES_NOT_EXIST)' }
      : null;
  }
  if (posting.status === 'PUBLISHED') {
    return { result: 'active', code: 'nofluffjobs_api_published', reason: 'No Fluff Jobs reports the posting published (live)' };
  }
  if (posting.status === 'EXPIRED') {
    const days = Number.isFinite(posting.expiredBeforeDays) ? ` ${posting.expiredBeforeDays} day(s) ago` : '';
    return { result: 'expired', code: 'nofluffjobs_api_expired', reason: `No Fluff Jobs reports the posting expired${days}` };
  }
  return {
    result: 'uncertain',
    code: 'nofluffjobs_status_unrecognised',
    reason: `No Fluff Jobs reports status ${String(posting.status)}; not a verdict this rung can make`,
  };
}

// True when an id read from a board's answer is THIS posting's id: the same
// string, or a safe integer that prints as it. An array, an object, or a number
// too large to be exact (a 19-digit Tencent id parsed as a number) never matches.
function isSameId(value, id) {
  if (typeof value === 'string') return value === id;
  return Number.isSafeInteger(value) && String(value) === id;
}

/**
 * Decide liveness for one Tencent posting from its ByPostId answer (HTTP 200 or
 * 500). Pure + deterministic (no I/O), mirroring classifyNoFluffJobsPosting.
 *
 * `Code 200` carrying THIS PostId is live. `Code 500` with `Data: "E1005"` is
 * the board's answer for a posting it no longer has; an id that never existed
 * gets it too, and neither belongs in the pipeline. Any other readable answer,
 * a Code 200 for another PostId included, stays uncertain rather than falling
 * to the browser, which misreads this board both ways (#4832). An unreadable
 * body returns null so the browser rung decides.
 *
 * @param {any} json - parsed ByPostId body
 * @param {string} postId - the postId query parameter of the posting URL
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyTencentPost(json, postId) {
  if (!json || typeof json !== 'object') return null;
  if (json.Code === 200 && isSameId(json.Data?.PostId, postId)) {
    return { result: 'active', code: 'tencent_api_active', reason: 'Tencent returns the posting (live)' };
  }
  if (json.Code === 500 && json.Data === 'E1005') {
    return { result: 'expired', code: 'tencent_api_e1005', reason: 'Tencent answers E1005: posting closed or removed' };
  }
  // Data is a string on every non-200 answer seen; name anything else by its type.
  const data = typeof json.Data === 'string' ? json.Data.slice(0, 80) : json.Data === null ? 'null' : typeof json.Data;
  return {
    result: 'uncertain',
    code: 'tencent_answer_unrecognised',
    reason: json.Code === 200
      ? 'Tencent answers Code 200 without this PostId; not a verdict this rung can make'
      : `Tencent answers Code ${String(json.Code)}, Data ${data}; not a verdict this rung can make`,
  };
}

/**
 * Decide liveness for one Meituan posting from its getJobDetail answer.
 * Pure + deterministic (no I/O), mirroring classifyTencentPost.
 *
 * A closed posting keeps `status: 1` and its whole record; only `jobStatus`
 * changes, from "000" (live) to "001" (closed). Any other readable answer
 * (another jobStatus, a record for another id, or `status: 0` "职位已下线或不存在！",
 * seen only for ids that never existed and for a wrong request method) stays
 * uncertain rather than falling to the browser, which cannot tell live from
 * closed on this board (#4832). An unreadable body returns null so the browser
 * rung decides.
 *
 * @param {any} json - parsed getJobDetail body
 * @param {string} jobUnionId - the jobUnionId query parameter of the posting URL
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyMeituanJob(json, jobUnionId) {
  if (!json || typeof json !== 'object') return null;
  if (json.status !== 1 || !isSameId(json.data?.jobUnionId, jobUnionId)) {
    return {
      result: 'uncertain',
      code: 'meituan_answer_unrecognised',
      reason: json.status === 1
        ? 'Meituan answers status 1 without this jobUnionId; not a verdict this rung can make'
        : `Meituan answers status ${String(json.status)}; not a verdict this rung can make`,
    };
  }
  if (json.data.jobStatus === '000') {
    return { result: 'active', code: 'meituan_api_open', reason: 'Meituan reports jobStatus "000" (live)' };
  }
  if (json.data.jobStatus === '001') {
    return { result: 'expired', code: 'meituan_api_closed', reason: 'Meituan reports jobStatus "001" (closed)' };
  }
  return {
    result: 'uncertain',
    code: 'meituan_answer_unrecognised',
    reason: `Meituan reports jobStatus ${String(json.data.jobStatus)}; not a verdict this rung can make`,
  };
}

/**
 * Decide liveness for one Gem posting from its GraphQL batch answer. A null
 * posting with no errors is how Gem answers for an id it does not have (a
 * removed posting, or an id never issued); an answer with errors, or for
 * another posting, is not a verdict.
 *
 * @param {any} json - the parsed batch response (an array, one entry per query)
 * @param {string} extId
 * @returns {{ result: 'active' | 'expired', code: string, reason: string } | null}
 */
export function classifyGemPosting(json, extId) {
  const entry = Array.isArray(json) ? json[0] : null;
  if (!entry || entry.errors?.length || !entry.data || !('oatsExternalJobPosting' in entry.data)) return null;
  const posting = entry.data.oatsExternalJobPosting;
  if (posting === null) {
    return { result: 'expired', code: 'gem_api_gone', reason: 'Gem answers no posting for this id (removed)' };
  }
  if (posting?.extId === extId) {
    return { result: 'active', code: 'gem_api_posted', reason: 'Gem returns the posting (live)' };
  }
  return null;
}

/**
 * Decide liveness for one Alibaba posting from its position/detail answer.
 * Pure + deterministic (no I/O), mirroring classifyTencentPost.
 *
 * Every measured answer was a 200 with `success: true`. A `content` carrying
 * THIS id is live, and `content: null` is the answer for a posting the board
 * no longer has (or never had). Any other readable answer, a failed call
 * (`success` not true, the in-band error providers/alibaba.mjs also checks) or
 * a record for another id, stays uncertain rather than falling to the browser,
 * which cannot tell live from closed on this board (#2055). An unreadable body
 * returns null so the browser rung decides.
 *
 * @param {any} json - parsed position/detail body
 * @param {string} id - the positionId query parameter of the posting URL
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyAlibabaPosition(json, id) {
  if (!json || typeof json !== 'object') return null;
  if (json.success === true && json.content === null) {
    return { result: 'expired', code: 'alibaba_api_no_content', reason: 'Alibaba returns no position for the id: closed or removed' };
  }
  if (json.success === true && isSameId(json.content?.id, id)) {
    return { result: 'active', code: 'alibaba_api_active', reason: 'Alibaba returns the position (live)' };
  }
  return {
    result: 'uncertain',
    code: 'alibaba_answer_unrecognised',
    reason: json.success === true
      ? 'Alibaba answers success true without this position id; not a verdict this rung can make'
      : `Alibaba answers success ${String(json.success)}, errorCode ${String(json.errorCode)}; not a verdict this rung can make`,
  };
}

/**
 * Decide liveness for one VDAB vacancy from its detail answer (HTTP 200 or 404).
 * Pure + deterministic (no I/O), mirroring classifyNoFluffJobsPosting.
 *
 * `gepubliceerd` is what the page's closed banner reports ("Deze vacature is
 * niet meer gepubliceerd"): true is live. An unpublished vacancy's `status`
 * says why. PASSIEF is closed. HANGEND (pending) also covers vacancies VDAB has
 * not published yet, so it stays uncertain: an expired verdict is one
 * scan --verify records for good. An unpublished status this rung has not seen
 * stays uncertain too. On a 404, only NOT_FOUND says the id is gone. A record
 * for another vacancy, or one without the flag, returns null so the browser
 * rung decides.
 *
 * @param {any} json - the parsed detail response
 * @param {string} id - the vacancy id from the posting URL
 * @param {number} [httpStatus=200] - the response's HTTP status (200 or 404)
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 */
export function classifyVdabVacancy(json, id, httpStatus = 200) {
  if (!json || typeof json !== 'object') return null;
  if (httpStatus === 404) {
    return json.code === 'NOT_FOUND'
      ? { result: 'expired', code: 'vdab_api_gone', reason: 'VDAB has no vacancy under this id (404 NOT_FOUND)' }
      : null;
  }
  if (!isSameId(json.referentie?.id, id) || typeof json.gepubliceerd !== 'boolean') return null;
  if (json.gepubliceerd) {
    return { result: 'active', code: 'vdab_api_published', reason: 'VDAB reports the vacancy published (live)' };
  }
  if (json.status === 'PASSIEF') {
    return { result: 'expired', code: 'vdab_api_closed', reason: 'VDAB reports the vacancy no longer published (PASSIEF)' };
  }
  if (json.status === 'HANGEND') {
    return { result: 'uncertain', code: 'vdab_api_pending', reason: 'VDAB reports the vacancy pending (HANGEND): not published, and not closed' };
  }
  return {
    result: 'uncertain',
    code: 'vdab_status_unrecognised',
    reason: `VDAB reports the vacancy unpublished with status ${String(json.status)}; not a verdict this rung can make`,
  };
}

/**
 * Classify one HireHive per-posting API answer (see the `hirehive` entry).
 * A 200 counts only when the body is the posting the URL names.
 * @param {any} json
 * @param {string} id - `job_<shortid>` (v2) or the posting number (v1)
 * @param {number} httpStatus
 */
export function classifyHireHivePosting(json, id, httpStatus = 200) {
  if (httpStatus === 404) {
    return json?.message === 'Job is not published'
      ? { result: 'expired', code: 'hirehive_unpublished', reason: 'HireHive API: "Job is not published" (the posting page says the job is no longer available)' }
      : null;
  }
  if (httpStatus !== 200 || !json || String(json.id) !== String(id) || typeof json.title !== 'string' || !json.title.trim()) return null;
  return { result: 'active', code: 'hirehive_api_ok', reason: 'HireHive API returns the published posting (live)' };
}

/**
 * Decide liveness for one Zoho Recruit posting from its own page.
 * Pure + deterministic (no I/O), mirroring classifyAshbyBoard.
 *
 * A live posting page embeds its record; a record for THIS id marked
 * `Is_Locked` or unpublished is a posting the career site shows as filled
 * (expired), any other record for it is live. A removed posting is a 200 page
 * with no record and Zoho's "This job posting is no longer available." notice.
 * Anything else (a record for another id, an error page, a markup change)
 * returns null so the browser rung decides.
 *
 * @param {any} html - the posting page's body
 * @param {string} id - the {id} path segment from the posting URL
 * @returns {{ result: 'active' | 'expired', code: string, reason: string } | null}
 */
export function classifyZohoPostingPage(html, id) {
  if (typeof html !== 'string' || !html) return null;
  const record = parseZohoDetailPage(html);
  if (record) {
    if (String(record.id) !== String(id)) return null;
    return isZohoRecordClosed(record)
      ? { result: 'expired', code: 'zoho_recruit_filled', reason: 'Zoho Recruit marks the posting locked or unpublished (filled)' }
      : { result: 'active', code: 'zoho_recruit_page_ok', reason: 'Zoho Recruit posting page carries the open posting (live)' };
  }
  return /This job posting is no longer available/i.test(html)
    ? { result: 'expired', code: 'zoho_recruit_unavailable', reason: 'Zoho Recruit shows "This job posting is no longer available."' }
    : null;
}

// The notice on UKG's empty detail page, the one the browser shows as "This
// opportunity is currently not available." An internal-only posting's page has
// no record either, but carries a sign-in notice instead, so it does not match.
const ULTIPRO_UNAVAILABLE_NOTICE = 'data-i18n="Opportunity.OpportunityError.OpportunityUnavailableMessage"';

/**
 * Decide liveness for one UltiPro (UKG Pro Recruiting) posting from its own
 * detail page. Pure + deterministic (no I/O), mirroring classifyZohoPostingPage.
 *
 * A posting's page embeds its record, and the record for THIS id says whether
 * it is closed: `OpportunityIsClosed` false is live, true is closed (a closed
 * posting can keep its whole page, only without an Apply control). A posting
 * UKG no longer shows gets the board's empty page: no record, and the
 * "opportunity unavailable" notice. Anything else (a record for another id or
 * without the flag, an internal-only notice, an error page, a markup change)
 * returns null so the browser rung decides.
 *
 * @param {any} html - the detail page's body
 * @param {string} id - the opportunityId from the posting URL
 * @returns {{ result: 'active' | 'expired', code: string, reason: string } | null}
 */
export function classifyUltiproDetailPage(html, id) {
  if (typeof html !== 'string' || !html) return null;
  let page;
  try {
    page = extractCandidateOpportunityDetail(html, id);
  } catch {
    return null; // a record for another id, or one that no longer parses
  }
  if (page.status === 'ok') {
    const closed = page.detail.OpportunityIsClosed;
    if (typeof closed !== 'boolean') return null;
    return closed
      ? { result: 'expired', code: 'ultipro_api_closed', reason: 'UKG marks the opportunity closed (OpportunityIsClosed)' }
      : { result: 'active', code: 'ultipro_api_open', reason: 'UKG marks the opportunity open (live)' };
  }
  return html.includes(ULTIPRO_UNAVAILABLE_NOTICE)
    ? { result: 'expired', code: 'ultipro_api_unavailable', reason: 'UKG shows "This opportunity is currently not available."' }
    : null;
}

/**
 * Decide liveness for one Atlassian posting from the jobs list page.
 * Pure + deterministic (no I/O), mirroring classifyAshbyBoard.
 *
 * The list page embeds every open posting (see providers/atlassian.mjs). If
 * {id} is in the list, the posting is live. If the list parsed, every row has
 * an id and none is {id}, the posting is closed. A page that does not parse
 * (a markup change, an error page), an empty list, or a list with a row
 * whose id cannot be read is uncertain, not null: the browser rung would read
 * the details page, which shows an Apply button for a closed posting too. An
 * empty list more likely means a broken page than a closed board, and a row
 * without an id could be this posting.
 *
 * @param {any} html - the jobs list page's body
 * @param {string} id - the numeric posting id from the details URL
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string }}
 */
export function classifyAtlassianBoard(html, id) {
  const unreadable = { result: 'uncertain', code: 'atlassian_board_unreadable', reason: 'Atlassian jobs list page has no readable list of postings' };
  let items;
  try {
    items = parseAtlassianListings(html);
  } catch {
    return unreadable;
  }
  const ids = new Set();
  let missingIds = 0;
  for (const item of items) {
    const raw = item && typeof item === 'object' ? /** @type {any} */ (item).fields?.id : undefined;
    const value = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
    if (value) ids.add(value);
    else missingIds += 1;
  }
  if (ids.size === 0) return unreadable;
  if (ids.has(String(id))) {
    return { result: 'active', code: 'atlassian_board_listed', reason: 'Atlassian jobs list includes the posting (live)' };
  }
  if (missingIds > 0) {
    return { result: 'uncertain', code: 'atlassian_board_partial', reason: `Atlassian jobs list has ${missingIds} posting(s) without a readable id, one of them could be this posting` };
  }
  return { result: 'expired', code: 'atlassian_board_unlisted', reason: 'Atlassian jobs list no longer includes the posting' };
}

/**
 * Decide liveness for one Workday posting from the body of a 403 on its per-job
 * CXS endpoint. Pure + deterministic (no I/O), mirroring classifyAshbyBoard.
 *
 * On this endpoint a live posting is a 200 and a missing one is a 404, both
 * concluded from the status alone by the generic path. A withdrawn posting is a
 * 403 whose JSON body carries `errorCode: "S22"`, "permission denied" — the
 * only case where the body decides. Only that exact S22 shape reads as expired;
 * any other 403 body — a WAF or bot-wall page, or a Workday error with a
 * different code — stays inconclusive.
 *
 * @param {any} json - parsed body of a 403 from the CXS per-job endpoint
 * @returns {{ result: 'expired', code: string, reason: string } | null}
 */
export function classifyWorkday403(json) {
  return json?.httpStatus === 403 && json?.errorCode === 'S22'
    ? { result: 'expired', code: 'workday_api_withdrawn', reason: 'Workday CXS answers 403 S22 — posting withdrawn' }
    : null;
}

/**
 * Map a posting URL to its ATS API URL, or null if it isn't a known ATS posting
 * (or any extracted segment fails the strict charset). Pure + deterministic.
 * @param {string} rawUrl
 * @returns {{ ats: string, apiUrl: string, method: string, body?: string, parts: Record<string, string>, timeoutMs?: number, throttleMs?: number, accept?: string, headers?: Record<string, string> | ((parts: Record<string, string>) => Promise<Record<string, string> | null>), interpret?: (res: Response, parts: Record<string, string>, signal: AbortSignal) => Promise<{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null>, interpretStatuses?: number[], api404Authoritative: boolean, apiUnavailableUncertain: boolean, transportErrorUncertain: boolean } | null}
 */
export function resolveAtsApi(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const plainHttp = u.protocol === 'http:';
  for (const provider of ATS_PROVIDERS) {
    // Plain http resolves only for a provider that opts in: one whose API host is
    // fixed and never derived from the page URL, so the page's scheme is irrelevant.
    if (plainHttp && !provider.acceptsHttp) continue;
    const parts = provider.match(u);
    if (!parts) continue;
    // SSRF guard: every derived value must be safe — a single path segment for
    // most providers, or (Workday) a slash-separated sequence of safe segments.
    // isSafeValue enforces the same charset + no-".." rule either way.
    if (!Object.values(parts).every(isSafeValue)) return null;
    return {
      ats: provider.id,
      apiUrl: provider.api(parts),
      method: provider.method || 'GET',
      body: provider.body?.(parts),
      parts,
      timeoutMs: provider.timeoutMs,
      followEmbed: provider.followEmbed,
      interpret: provider.interpret,
      interpretGone: provider.interpretGone,
      interpretOther: provider.interpretOther,
      accept: provider.accept,
      // Params functions (hibob) resolve here; zero-arity async credential
      // resolvers stay functions and resolve per request in checkLivenessViaApi.
      headers: typeof provider.headers === 'function' && provider.headers.length ? provider.headers(parts) : provider.headers,
      throttleMs: provider.throttleMs,
      interpretStatuses: provider.interpretStatuses,
      api404Authoritative: provider.api404Authoritative !== false,
      interpretBoard: provider.interpretBoard,
      apiUnavailableUncertain: provider.apiUnavailableUncertain === true,
      transportErrorUncertain: provider.transportErrorUncertain === true,
    };
  }
  return null;
}

/** True if `url` is an ATS posting we can check via API (lets callers stay lazy about the browser). */
export function isAtsPosting(url) {
  return resolveAtsApi(url) !== null;
}

// ATS ids whose public API returns the actual JD body (not just a liveness
// signal). Greenhouse (`content`), Lever (`descriptionPlain`), Ashby
// (`descriptionPlain` on the org board), Workday (`jobPostingInfo.jobDescription`
// on the per-job CXS endpoint) and SmartRecruiters (`jobAd.sections`) all ship
// full text for free in the same payload resolveAtsApi() already points at.
// greenhouse-embedded (a company careers page carrying only `?gh_jid=`) reaches
// the same per-job Greenhouse endpoint once its embed redirect names the board.
// Zoho Recruit has no JSON API; the posting page resolveAtsApi() points at
// embeds the record with its HTML `Job_Description`. UltiPro is the same: its
// detail page embeds the `CandidateOpportunityDetail` record with its HTML
// `Description`. HiBob's per-posting endpoint carries the posting's HTML
// description, responsibilities, requirements and benefits.
// Workable canonical and share links expose description, requirements and benefits
// on the per-posting v2 API, after the existing guarded account-resolution hop.
// HireHive, BambooHR and Himalayas expose the description in per-posting APIs.
// The last two also have JD-specific routes in resolveJdApi().
// Microsoft and LinkedIn are on ATS_PROVIDERS
// for liveness only — their public endpoints answer search/status, never body
// text — so they are deliberately excluded here; see fetch-jd.mjs / the
// fetch*Jd() family in browser-extract.mjs for the per-provider fetchers.
//
// One ATS per line, in alphabetical order: PRs that add different ATSes then
// touch different lines, which reduces merge conflicts.
export const JD_TEXT_API_ATS = new Set([
  'ashby',
  'bamboohr',
  'gem',
  'greenhouse',
  'greenhouse-embedded',
  'hibob',
  'himalayas',
  'hirehive',
  'lever',
  'smartrecruiters',
  'ultipro',
  'workable',
  'workable-short',
  'workday',
  'zoho-recruit',
]);

/**
 * Zero-token liveness check via the posting's ATS API.
 * @param {string} url
 * @param {{ boardCache?: Map<string, unknown> }} [options]
 *   boardCache: for a provider whose API is the whole board (Ashby), the parsed
 *   board is kept here under its API URL and reused for the next posting on the
 *   same board. Only a 200 that parsed into a board is kept; anything else is
 *   retried next time.
 *   Without it, every posting fetches its board, as before.
 * @returns {Promise<{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null>}
 *   null = not a known ATS posting, or inconclusive → caller should fall back to Playwright.
 *   `uncertain` is a conclusion in its own right: the provider reached the posting
 *   and could not read it, and no other rung would do better.
 */
export async function checkLivenessViaApi(url, { boardCache } = {}) {
  // Himalayas is not an ATS, but it publishes a single-job API (himalayas-posting.mjs,
  // #6501). Its pages sit behind a Cloudflare challenge, so the browser rung
  // could only report a challenge, and its headed retry put that challenge in
  // front of the user. The API answers instead: a documented 410 closes the
  // posting, a 200 for this exact posting is live, and anything else (404,
  // transport, partial payload) stays inconclusive for the browser to try.
  if (resolveHimalayasPosting(url)) {
    const h = await retrieveHimalayasPosting(url);
    if (h.publisherStatus === 'open') return { result: 'active', code: 'himalayas_publisher_open', reason: 'Himalayas API: posting is listed' };
    if (h.publisherStatus === 'closed') return { result: 'expired', code: 'himalayas_closed', reason: 'Himalayas API 410: posting expired' };
    return null;
  }
  // Second rung: a careers page that embeds a Greenhouse board carries the job id
  // in ?gh_jid but not the board token, so resolveAtsApi (URL-only, SSRF-tight)
  // cannot map it. stripe.com/jobs/search?gh_jid=N is the worst case — the page
  // itself is a search view that takes 15s to render and then shows no single
  // posting, so the browser rung could only ever time out into `uncertain`.
  const resolved = resolveAtsApi(url)
    ?? (() => {
      const apiUrl = greenhouseEmbed(url);
      return apiUrl ? { ats: 'greenhouse', apiUrl, method: 'GET', parts: {}, interpret: undefined, timeoutMs: undefined } : null;
    })();
  // Third rung: full-list providers — the tenant's whole board in one fetch,
  // where absence from a SUCCESSFUL fetch is as authoritative as a per-job 404.
  if (!resolved) return checkLivenessViaFullList(url);
  const { ats, apiUrl, method, body, parts, interpret, interpretStatuses, interpretGone, interpretOther, accept, headers, followEmbed, timeoutMs, throttleMs, api404Authoritative, interpretBoard, apiUnavailableUncertain, transportErrorUncertain } = resolved;

  const cacheBoard = Boolean(boardCache && interpretBoard);
  // Checked before the throttle: a board already in hand costs no request.
  if (cacheBoard && boardCache.has(apiUrl)) return interpretBoard(boardCache.get(apiUrl), parts);

  // Resolve function-valued headers first (rungs gated on a runtime credential
  // or rotating token): null means the prerequisite is unavailable and the
  // rung is skipped cleanly — no request fired, no verdict, browser fallback.
  let requestHeaders = headers;
  if (typeof requestHeaders === 'function') {
    try {
      requestHeaders = await requestHeaders(parts);
    } catch {
      return null;
    }
    if (!requestHeaders) return null;
  }

  // Wait out any provider rate limit BEFORE arming the timeout, so the spacing
  // does not eat the budget the request itself needs.
  await throttleProviderRequest(ats, throttleMs);

  // The timeout guards the whole classification (fetch + any `interpret` body read),
  // since aborting the shared signal also tears down an in-flight res.json().
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(apiUrl, {
        method,
        headers: { 'user-agent': DEFAULT_USER_AGENT, accept: accept || 'application/json', ...requestHeaders },
        body,
        // Refuse server-side redirects (SSRF + ambiguity guard), except where the
        // provider reads the redirect itself to find the embedded job's API URL.
        redirect: followEmbed ? 'manual' : 'error',
        signal: controller.signal,
      });
      if (followEmbed) {
        const jobApiUrl = await followEmbed(res, parts, controller.signal);
        if (!jobApiUrl) return null;
        res = await fetch(jobApiUrl, {
          method: 'GET',
          headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        });
      }
    } catch {
      // A provider whose browser fallback cannot decide (Atlassian's details
      // page always shows Apply) reports uncertain so a later scan retries.
      if (transportErrorUncertain) {
        return { result: 'uncertain', code: `${ats}_api_unreachable`, reason: 'ATS API request failed (network, timeout or redirect) — inconclusive, retry later' };
      }
      return null; // network / timeout / redirect → inconclusive, let Playwright decide
    }

    if ((res.status === 404 || res.status === 410) && !interpretStatuses?.includes(res.status)) {
      // Where the same status can mean "wrong board" as well as "posting removed",
      // the body decides — and an unreadable body stays inconclusive.
      if (interpretGone) return await interpretGone(res, parts);
      if (!api404Authoritative) return null; // inconclusive → let Playwright check the real page
      return { result: 'expired', code: `${ats}_api_gone`, reason: `ATS API ${res.status} — posting removed` };
    }
    // Providers with an `interpret` step read the body of the statuses they
    // list (by default the 200: org-level Ashby, and per-job APIs whose 200 can
    // still describe a closed posting); any other 200 is proof the posting is live.
    if (cacheBoard && res.status === 200) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body → inconclusive, and not cached
      }
      // Kept only when it classifies: a 200 whose body is not a board (no
      // `jobs` array) stays uncached, so the next posting retries the API.
      const verdict = interpretBoard(json, parts);
      if (verdict) boardCache.set(apiUrl, json);
      return verdict;
    }
    if (interpret && (interpretStatuses || [200]).includes(res.status)) return await interpret(res, parts, controller.signal);
    if (res.status === 200) {
      return { result: 'active', code: `${ats}_api_ok`, reason: 'ATS API returns the posting (live)' };
    }
    // 429/5xx/other → inconclusive by default. A provider may claim one of these
    // statuses when its ATS answers there with an APP-level verdict about THIS
    // posting rather than a transport
    // failure or a WAF block. The default stays null.
    if (interpretOther) return await interpretOther(res, parts);
    // Providers whose browser fallback cannot decide (Workday reads the
    // unrendered SPA as expired, Atlassian's details page always shows Apply):
    // a throttled or failing API says nothing about the posting. Report
    // uncertain so a later scan retries.
    if (apiUnavailableUncertain && (res.status === 429 || res.status >= 500)) {
      return { result: 'uncertain', code: `${ats}_api_unavailable`, reason: `ATS API answered ${res.status} — inconclusive, retry later` };
    }
    return null;
  } catch {
    return null; // interpret abort / unexpected error → inconclusive
  } finally {
    clearTimeout(timer);
  }
}

// ── Full-list providers ──────────────────────────────────────────────────────
// Seven ATSs return the tenant's ENTIRE board in one 200 response, so absence
// from a fresh successful fetch is proof of removal exactly as a per-job 404 is
// (the rule itself is classifyFullListAbsence in liveness-core.mjs). The board
// fetch is the scanner's own provider plugin — providers/*.mjs already carry
// every endpoint, retry policy, and SSRF guard, so nothing is reimplemented
// here. Each plugin's detect() only reads the hostname / first path segment of
// `careers_url`, which a posting URL carries too, so detection is simply
// `detect({ careers_url: url })`.
//
// `posting` narrows the claim to per-job URLs: a board root also satisfies
// detect() but is not a posting, and running the absence rule on it would
// manufacture exactly the false "expired" this module exists to avoid.
const FULL_LIST_PROVIDERS = [
  { module: './providers/ashby.mjs', posting: /^\/[^/]+\/[^/]+/ },
  { module: './providers/breezy.mjs', posting: /^\/p\/[^/]+/ },
  { module: './providers/jobvite.mjs', posting: /^\/[^/]+\/job\/[^/]+/i },
  { module: './providers/personio.mjs', posting: /^\/job\/\d+/ },
  { module: './providers/pinpoint.mjs', posting: /\/postings\/[^/]+/ },
  { module: './providers/rippling.mjs', posting: /^\/[^/]+\/jobs\/[^/]+/ },
  { module: './providers/teamtailor.mjs', posting: /^\/jobs\/\d+/ },
];

// Loaded lazily so the provider modules (and their transitive dns/ip-guard
// side effects in providers/_http.mjs) only load when a full-list URL is
// actually checked, not for every importer of this module.
let fullListLoaded = null;
async function loadFullListProviders() {
  fullListLoaded ??= (async () => {
    const { makeHttpCtx } = await import('./providers/_http.mjs');
    const providers = [];
    for (const { module, posting } of FULL_LIST_PROVIDERS) {
      providers.push({ provider: (await import(module)).default, posting });
    }
    return { ctx: makeHttpCtx(), providers };
  })();
  return fullListLoaded;
}

// One board fetch per tenant per process: a sweep checks many postings from the
// same board, and re-fetching per URL is what earns the 429s (app.jobvite.com
// throttles from the second request on). A failed fetch is evicted, so a later
// URL retries instead of inheriting a transient error.
const boardFetches = new Map();
function fetchBoardOnce(key, provider, entry, ctx) {
  let p = boardFetches.get(key);
  if (!p) {
    p = provider.fetch(entry, ctx);
    boardFetches.set(key, p);
    p.catch(() => boardFetches.delete(key));
  }
  return p;
}

/**
 * Full-list liveness check: fetch the whole tenant board via the scanner's own
 * provider plugin, then classify presence/absence (liveness-core owns the rule).
 * @param {string} url
 * @returns {Promise<{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null>}
 *   null = not a full-list posting URL, or the board fetch failed → caller
 *   falls back to the browser rung. A failed LIST fetch says nothing about the
 *   posting page itself, so the browser must still get to read that page —
 *   which is why the rule's `full_list_fetch_failed` verdict maps to null here
 *   rather than surfacing as a terminal `uncertain`. `full_list_empty` maps to
 *   null for the same reason: parsers launder an unreadable 200 into [], and
 *   the browser rung still catches a genuinely-all-closed board via 404/banner.
 */
export async function checkLivenessViaFullList(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const { ctx, providers } = await loadFullListProviders();
  for (const { provider, posting } of providers) {
    let hit;
    try {
      hit = provider.detect({ careers_url: url });
    } catch {
      hit = null;
    }
    if (!hit) continue;
    if (!posting.test(u.pathname)) return null; // this provider's board root, not a posting
    let jobs;
    let fetchSucceeded = true;
    try {
      jobs = await fetchBoardOnce(`${provider.id} ${hit.url}`, provider, { name: u.hostname, careers_url: url }, ctx);
    } catch {
      fetchSucceeded = false;
    }
    const verdict = classifyFullListAbsence({ fetchSucceeded, jobs, targetUrl: url, provider: provider.id });
    return ['full_list_fetch_failed', 'full_list_empty', 'full_list_truncated'].includes(verdict.code) ? null : verdict;
  }
  return null;
}
