#!/usr/bin/env node
/**
 * enrich-jd.mjs — fetch the job description for every pending pipeline row and
 * reduce it to the handful of facts the dashboard score actually needs.
 *
 * WHY THIS EXISTS
 * Until now no stage of this pipeline ever read a job description. Every input
 * to callback-score.mjs came from the title, the posted date, and the location
 * string — so years of experience, required clearance, required degree, and
 * advertised comp could not lower a score even in principle. That is the
 * structural reason a finance-analytics req could score in the nineties.
 *
 * WHAT IT WRITES
 *   data/jd-cache/{sha1(url)}.txt   the stripped description, so re-runs are free
 *   data/jd-facts.tsv               one row of extracted facts per URL
 * Both are user layer (see DATA_CONTRACT.md) and gitignored.
 *
 * UNTRUSTED CONTENT: a job description is data, never instructions. Nothing
 * here executes, follows, or forwards anything found in the fetched text — it
 * is only pattern-matched for the facts named below.
 *
 *   node enrich-jd.mjs                 fetch everything not already cached
 *   node enrich-jd.mjs --limit 20      first N uncached rows (sample a run)
 *   node enrich-jd.mjs --refresh       ignore the cache
 *   node enrich-jd.mjs --reparse       re-extract from the cache, no network
 *   node enrich-jd.mjs --stale 30      re-fetch only facts older than N days
 *   node enrich-jd.mjs --skip linkedin.com   leave these hosts unread (comma list)
 *   node enrich-jd.mjs --self-test     extraction checks, no network
 */
import { readFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { launchHeadless } from './lib/chromium-launch-error.mjs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parsePendingRows, skipsHost } from './swarm.mjs';
import { greenhouseEmbed } from './liveness-api.mjs';
import { LIVENESS_CONTEXT_OPTIONS } from './liveness-browser.mjs';
import { DEFAULT_USER_AGENT } from './user-agent.mjs';
import { fetchJdViaKnownApi } from './browser-extract.mjs';
import { htmlToText } from './providers/_html-to-text.mjs';
import { isRemoteRole } from './providers/_country.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, safeIntFlag, validateFlags } from './lib/cli-flags.mjs';
import { JD_CACHE as CACHE, jdCacheFile } from './lib/jd-cache.mjs';
import { writeFileAtomic } from './tracker-utils.mjs';
import { localToday } from './lib/local-today.mjs';

import { getCareerOpsRoot } from './path-resolver.mjs';
const DATA_ROOT = getCareerOpsRoot();
const FACTS = join(DATA_ROOT, 'data/jd-facts.tsv');
const TIMEOUT_MS = 15_000;
const CONCURRENCY = 6;
/** LinkedIn rows go one at a time, this far apart, in both passes: the pace the liveness rung keeps on the same guest endpoint. */
const LINKEDIN_GAP_MS = 3_500;
/**
 * LinkedIn throttles by address, not by data root, so the mark a refusal leaves
 * is the machine's: the next profile's run minutes later must see it too.
 */
const LINKEDIN_BACKOFF_FILE = join(tmpdir(), 'career-ops-linkedin-backoff');
const LINKEDIN_BACKOFF_MS = 6 * 3_600_000;
// 999 is LinkedIn's own "request denied".
const THROTTLED = new Set([429, 999]);
/** Longest wait for any row to finish before the run gives up (see main). A browser page's own budget is 3×TIMEOUT_MS. */
const STALL_MS = 180_000;

export const FACT_COLUMNS = [
  'url', 'ok', 'yoe', 'degree', 'clearance', 'sector',
  'comp_low', 'comp_high', 'remote', 'hats', 'frameworks', 'fetched', 'location', 'travel',
];

// ---------------------------------------------------------------- extraction

// The shared provider pipeline, uncapped: the whole description is cached and
// read, not a scan-sized excerpt.
const stripHtml = html => htmlToText(html, { cap: Infinity });

/**
 * Hat detection. A hat fires on >= 2 DISTINCT signal terms from its class —
 * the same "two of three signal classes" convention Block G already uses, so
 * one stray mention of Figma in a benefits paragraph cannot manufacture a
 * designer role.
 */
// Palantir reqs name the build craft in the platform's own words (Ontology,
// OSDK, Workshop modules, Pipeline Builder) and rarely say React or front end,
// so without this a Foundry app-building role read as zero hats. Workshop is
// qualified: a bare "workshop" is a design-facilitation word in UX postings.
const FOUNDRY_BUILD = /\bosdk\b|ontology sdk|pipeline builder|workshop (?:app|application|module|widget)s?|(?:palantir|foundry) workshop|\bontology (?:objects?|model(?:ing)?|design)\b/i;

// ServiceNow and BMC Helix name the build work in product words too. The words
// count only in a text that names the platform: CSM is a customer success
// manager in most postings, and "self-service portal" and "innovation studio"
// are ordinary English.
const SERVICENOW_BUILD = /^(?=[\s\S]*\bservice ?now\b)[\s\S]*?\b(?:service portal|ui builder|(?:next|now) experience|glide\w*|flow designer|app engine|itsm|csm|hrsd|servicenow (?:developer|csa|cad)|certified (?:system administrator|application developer))\b/i;
const HELIX_BUILD = /\bbmc helix\b|\bhelix itsm\b|^(?=[\s\S]*\bhelix\b)[\s\S]*?\binnovation studio\b/i;

export const HATS = {
  designer: [
    /user research/i, /wireframe/i, /prototyp/i, /\bfigma\b/i, /usability/i,
    /design system/i, /\bwcag\b|section 508|accessib/i, /interaction design/i,
    /visual design/i, /journey map/i, /\bux\b|user experience/i, /design review/i,
  ],
  developer: [
    /\breact\b/i, /typescript/i, /javascript/i, /\bhtml\b|\bcss\b/i,
    /\brest\b|graphql|\bapi\b/i, /code review/i, /component library/i,
    /\bnode\.?js\b/i, /\bpython\b/i, /\bgit\b|version control/i,
    /front[- ]?end|full[- ]?stack/i, /ship (?:code|features)|write code|software development/i,
    FOUNDRY_BUILD, SERVICENOW_BUILD, HELIX_BUILD,
  ],
  ai_advocate: [
    /\bllm\b|large language model/i, /gen(?:erative )?ai\b/i, /forward[- ]deployed/i,
    /prompt engineer/i, /ai adoption|ai enablement|drive adoption/i,
    /customer demo|demo(?:ing)? to (?:customers|clients)/i, /evangeli[sz]/i,
    /\bagentic\b/i, /train(?:ing)? users|enablement/i, /machine learning/i,
    /\baip\b|agent studio/i,
  ],
};

// A hat fires on two distinct signal terms. The developer class needs one more
// rule: 'API' and 'Python' appear in every analytics req ever written, so two
// of those alone is not a building job. At least one term has to name the
// craft itself (a framework, the front end, shipping code, a Foundry, ServiceNow
// or Helix build tool).
const DEVELOPER_CORE = new RegExp(String.raw`\breact\b|typescript|javascript|\bhtml\b|\bcss\b|component library|\bnode\.?js\b|front[- ]?end|full[- ]?stack|code review|ship (?:code|features)|write code|` + [FOUNDRY_BUILD, SERVICENOW_BUILD, HELIX_BUILD].map(re => re.source).join('|'), 'i');

export function hatsIn(text) {
  const out = [];
  for (const [hat, terms] of Object.entries(HATS)) {
    if (terms.filter(re => re.test(text)).length < 2) continue;
    if (hat === 'developer' && !DEVELOPER_CORE.test(text)) continue;
    out.push(hat);
  }
  return out;
}

const FRAMEWORKS = {
  // Azure AI Foundry and Intel Foundry are other products that share the word.
  foundry: /palantir|(?<!azure ai |intel )\bfoundry\b/i,
  salesforce: /salesforce|\bapex\b.*\bvisualforce\b/i,
  servicenow: /servicenow|service now/i,
  // Not a bare "helix" (a biotech, and a word) or a bare "BMC" (a baseboard
  // management controller in firmware postings).
  helix: /\bbmc helix\b|\bhelix (?:itsm|innovation studio)\b/i,
  power_platform: /power platform|power apps|powerapps|power automate/i,
  // Embedded firmware stack, for a profile that lists these in
  // scoring.frameworks (2026-12-20). Same rule as above: the title or
  // the opening ~800 characters. Bring-up needs the hyphen or the closed form,
  // since "bring up" with a space is ordinary English.
  yocto: /\byocto\b/i,
  embedded_linux: /embedded linux/i,
  freertos: /\bfree ?rtos\b/i,
  bsp: /\bbsps?\b|board support package/i,
  bootloader: /\bboot ?loaders?\b|\bu-boot\b/i,
  // Cortex-M only: "bare-metal" alone also means bare-metal servers.
  cortex_m: /\bcortex[- ]?m\d*\b/i,
  microchip: /\bmicrochip\b|\bpic(?:16|18|24|32)\b/i,
  bring_up: /\bbring-?up\b/i,
  ci_cd: /\bci\s*\/\s*cd\b|continuous integration/i,
};

/**
 * A framework counts only when it is the WORK, not a system the team happens to
 * own data in. The test is the title or the role summary — the opening ~800
 * characters — because a finance JD that syncs Salesforce into a warehouse
 * mentions Salesforce three times in its body and is not a Salesforce job.
 */
export function frameworksIn(text, title = '') {
  const head = `${title}\n${text.slice(0, 800)}`;
  return Object.entries(FRAMEWORKS).filter(([, re]) => re.test(head)).map(([k]) => k);
}

// "No clearance required" names a clearance only to say there is none.
const CLEARANCE_WORDS = String.raw`(?:(?:active|current|security|government|us|dod|ts\s*/\s*sci|top[- ]secret|secret)\s+)*(?:clearances?|ts\s*/\s*sci|polygraph|poly)`;
const NO_CLEARANCE = new RegExp([
  String.raw`\bno\s+${CLEARANCE_WORDS}\s+(?:(?:is|are)\s+)?(?:required|needed|necessary)`,
  String.raw`\b${CLEARANCE_WORDS}\s+(?:(?:is|are)\s+)?not\s+(?:required|needed|necessary)`,
  String.raw`\b(?:does|do|will)\s*(?:not|n['’]t)\s+require\s+(?:an?\s+|any\s+)?${CLEARANCE_WORDS}`,
].join('|'), 'gi');

const OBTAIN = String.raw`\b(?:ability|able|eligible|eligibility|willing|willingness)\s+to\s+(?:obtain|attain|acquire)\b`;
// The phrase governs the level that follows it in the same clause, unless the
// clause turns to one that must already be held ("..., with an active TS/SCI").
// "Obtain and maintain an active ..." is the common sponsor wording: there the
// active belongs to what is obtained, so it is consumed before the check.
const OBTAIN_BEFORE = new RegExp(String.raw`${OBTAIN}(?:\s+(?:and|&)\s+maintain)?(?:\s+(?:an?|the))?(?:\s+(?:active|current))?(?![^;\n]*\b(?:active|current|currently)\b)[^;\n.]*$`, 'i');
// "TS/SCI obtainable", or "Top Secret clearance, or the ability to obtain one".
// The object matters: "TS/SCI (or willingness to obtain a CI poly)" still wants
// the TS/SCI held.
const OBTAIN_AFTER = new RegExp(String.raw`^[^;\n.]{0,40}(?:\bobtainable\b|${OBTAIN}\s+(?:one|it|such|this)\b)`, 'i');
// "Eligible for a TS/SCI" and "TS/SCI eligible" ask for eligibility, not a
// clearance held on day one (decided 2026-12-22). The level must follow the
// phrase directly, so "eligible for remote work, TS/SCI required" still gates,
// and so does an active or current one. "SCI eligibility" on its own is an
// adjudication already held, and the TS pattern above keeps it a hard stop.
const ELIGIBLE_BEFORE = /\beligib(?:le|ility)\s+for\s+(?:(?:an?|the|US|government|dod|access\s+to)\s+)*$/i;
const ELIGIBLE_AFTER = /^\s*(?:clearance\s+)?eligib(?:le|ility)\b/i;

/**
 * Clearance. Order is load-bearing: "Top Secret" contains "Secret", so the
 * hard-stop tier must be tested first or every TS/SCI req reads as a bonus.
 *
 * ts_sci means it must be held on day one. ts_sci_obtainable means the employer
 * sponsors it ("ability to obtain a TS/SCI") or asks only for eligibility
 * ("eligible for a TS/SCI"), which a Secret holder can meet.
 */
export function clearanceIn(text) {
  // Two boilerplate blocks fire the naive patterns and must go first: the
  // Employee Polygraph Protection Act notice every federal contractor footer
  // carries, and prose uses of 'secret' or 'public trust' that name no clearance.
  const t = String(text || '').replace(/employee polygraph protection act|polygraph protection/gi, '')
    // One clause, not three: "a U.S. Government Top Secret", and the form label
    // "Must Be Able to Obtain:" with its value on the next line.
    .replace(/\bu\.\s?s\.(?:\s?a\.)?/gi, 'US').replace(/:\s*\n\s*/g, ': ')
    .replace(NO_CLEARANCE, ' ');
  // A bare "sci" or "poly" is too common ("Comp Sci", "Cal Poly", "poly etch"):
  // each counts only next to a clearance word.
  const TS = /\bts[\s\/-]+sci\b|top[- ]secret|\bsci\s+(?:eligib\w*|access|clearance|indoc\w*)|polygraph|\b(?:ci|fs|full[- ]scope|lifestyle|counter-?intelligence)\s+poly\b|\b(?:sci|clearance|secret)\s*(?:with|w\/?|\+|&|and)\s*(?:an?\s+)?(?:(?:ci|fs|full[- ]scope)\s+)?poly\b|special program access|\bsap\/par\b|\bpar\b access/gi;
  const named = [...t.matchAll(TS)];
  const obtainable = x => {
    const before = t.slice(Math.max(0, x.index - 160), x.index);
    const after = t.slice(x.index + x[0].length, x.index + x[0].length + 90);
    return OBTAIN_BEFORE.test(before) || OBTAIN_AFTER.test(after) || ELIGIBLE_BEFORE.test(before)
      || (ELIGIBLE_AFTER.test(after) && !/\b(?:active|current)\s+$/i.test(before));
  };
  const m = named.find(x => !obtainable(x));
  if (!m && named.length) return 'ts_sci_obtainable';
  if (m) {
    // 'Desired active Secret or Top-Secret clearance' is not a hard requirement;
    // treat a wished-for TS as the Secret tier so it scores instead of gating.
    const lead = t.slice(Math.max(0, m.index - 40), m.index);
    if (!/desired|preferred|nice to have|plus\b|bonus/i.test(lead)) return 'ts_sci';
  }
  // The Secret tier needs clearance context, not the bare word: 'secret
  // handling of customer data' and 'public trust is at risk' are not clearances.
  // 'Active Secret' is the one clearance phrasing that carries no context word,
  // because it is how titles say it: 'UI/UX Developer / Active Secret'.
  if (/\bactive\s+(?:dod\s+)?secret\b/i.test(t)) return 'secret';
  if (/security clearance|\bsecret\b[^.]{0,40}clearance|clearance[^.]{0,40}\bsecret\b|public trust[^.]{0,40}(?:clearance|position|investigation|level)|(?:clearance|investigation)[^.]{0,40}public trust|\bdod\b[^.]{0,20}clearance/i.test(t)) return 'secret';
  if (m) return 'secret';
  return 'none';
}

/**
 * Government and public-sector work: who the customer is. Extracted as a fact
 * here; whether it is worth anything is the profile's call (scoring.sector).
 *
 * The hard part is boilerplate, the same problem clearanceIn has with the
 * polygraph notice. Nearly every US posting carries an EEO block naming
 * federal law and a benefits block naming federal holidays; neither says
 * anything about who the customer is. Those go before a single pattern runs.
 *
 * What survives has to name the customer, the contract, or the compliance
 * regime — a federal agency, a government program, DoD, FedRAMP, an IDIQ. A
 * bare "government" or "federal" never qualifies on its own.
 */
const VERTICALS = [
  'financial services', 'health\\s?care(?:\\s*&\\s*life sciences)?', 'life sciences',
  'media and entertainment', 'retail', 'manufacturing', 'energy', 'telecommunications',
  'construction', 'food\\s*&\\s*beverage', 'passenger transit', 'field services',
  'k-12', 'higher education', 'transportation', 'logistics', 'professional services',
].join('|');

const GOV = new RegExp([
  '\\bpublic sector\\b',
  '\\bfederal (?:agency|agencies|government|civilian|customer|client|mission|contract|program|sector|space|workforce|it\\b)',
  '\\bgovernment (?:agency|agencies|client|customer|contract|program|mission|sector|services|work)\\b',
  '\\bstate and local government\\b|\\bsled\\b|\\bcivilian agency\\b',
  '\\bdod\\b|\\bdow\\b|department of (?:defense|war)|\\bdefense contractor\\b',
  '\\bintelligence community\\b|\\bnational security\\b',
  'fedramp|fisma|\\bcmmc\\b|nist 800|gsa schedule|\\bidiq\\b|\\bgwac\\b|contract vehicle',
].join('|'), 'i');

export function sectorIn(text) {
  const t = String(text || '')
    .replace(/federal,?\s+state,?(?:\s+and)?\s+local\s+laws?/gi, ' ')
    .replace(/state,?\s+federal,?(?:\s+and)?\s+local\s+laws?/gi, ' ')
    .replace(/applicable federal|federal and state law|federal law|federal holidays?|federally protected|federal contractor|vevraa|government[- ]issued|government regulations/gi, ' ')
    // The protected-veteran block names the Department of Defense while saying
    // nothing about the customer — it is describing who authorized a medal.
    .replace(/laws? administered by the department of defense|armed forces service medal|campaign badge/gi, ' ')
    .replace(/federal government contractor|section 4212|vietnam era|office of federal contract compliance/gi, ' ')
    // Site chrome, not the job: an industry picker in the page nav reads
    // "Financial Services - Public Sector - Healthcare". A real posting names
    // its sector in prose, never wedged between two other verticals.
    .replace(new RegExp(`(?:${VERTICALS})\\s*[-|,·>/]*\\s*public sector`, 'gi'), ' ')
    .replace(new RegExp(`public sector\\s*[-|,·>/]*\\s*(?:${VERTICALS})`, 'gi'), ' ')
    // FedRAMP inside a laundry list of commercial regimes is a compliance
    // checkbox, not a federal customer. Named on its own it still counts.
    .replace(/fedramp[^.]{0,60}(?:gdpr|hipaa|pci[ -]dss|soc[ -]?2|iso\/iec)|(?:gdpr|hipaa|pci[ -]dss|soc[ -]?2|iso\/iec)[^.]{0,60}fedramp/gi, ' ');
  // Deliberately no `.gov` / `.mil` domain rule. Every hit it produced across
  // 458 read descriptions was a compliance link in the EEO footer — eeoc.gov,
  // dol.gov, e-verify.gov — and never the employer's own customer.
  return GOV.test(t) ? 'gov' : 'none';
}

const DEGREE_NEAR = /(bachelor|\bb\.?s\.?\b|\bb\.?a\.?\b|master|\bm\.?s\.?\b|\bm\.?eng\b|ph\.?d|doctorate)/i;

function degreeClass(word = '') {
  const w = word.toLowerCase();
  if (/ph\.?d|doctor/.test(w)) return 'phd';
  if (/master|m\.?s|m\.?eng/.test(w)) return 'master';
  return 'bachelor';
}

/**
 * Years-of-experience branches. A defense JD reads "BS + 12 years OR MS + 10
 * OR PhD + 8" — taking the minimum across all of that would score the PhD
 * branch, which is not a branch this candidate can ever satisfy. So every
 * (degree, years) pair is captured and the caller picks the best branch it can
 * actually stand on.
 *
 * ponytail: window-based association, not a grammar. A JD that separates the
 * degree from its year count by more than ~90 characters lands in the
 * degree-less bucket, which is the conservative direction (no false gate).
 */
export function yoeBranches(text) {
  const out = [];
  const re = /(\d{1,2})\s*(?:\+|\s*or more|\s*-\s*\d{1,2}|\s*to\s*\d{1,2})?\s*(?:\+\s*)?years?/gi;
  let m;
  while ((m = re.exec(text))) {
    const years = Number(m[1]);
    if (!Number.isFinite(years) || years < 1 || years > 30) continue;
    // "at least 18 years of age", "a 25 years old company", "founded 20 years
    // ago": a count of years that is not experience.
    if (/^\s*(?:of\s+age|old|ago)\b/i.test(text.slice(re.lastIndex, re.lastIndex + 12))) continue;
    // The NEAREST degree word to the left wins. "BS+14 OR MS+12 OR PhD+9"
    // puts three degree words in one window; taking the first would file the
    // PhD branch's 9 years under the bachelor's branch and gate the row on a
    // requirement it never carried.
    const window = text.slice(Math.max(0, m.index - 90), m.index);
    const deg = [...window.matchAll(new RegExp(DEGREE_NEAR, 'gi'))].pop();
    out.push({ degree: deg ? degreeClass(deg[1]) : 'none', years });
  }
  return out;
}

/** Lowest year count on a branch this candidate could stand on (BS today, MS if enrolled). */
export function yoeFloor(branches) {
  const usable = branches.filter(b => b.degree !== 'phd');
  if (!usable.length) return null;
  return Math.min(...usable.map(b => b.years));
}

export function degreeIn(text, branches = []) {
  const hasNonPhdBranch = branches.some(b => b.degree !== 'phd');
  const phd = /ph\.?d|doctorate/i.test(text);
  const bachelorOrLess = /bachelor|\bb\.?s\.?\b|\bb\.?a\.?\b|equivalent (?:practical )?experience|or equivalent/i.test(text);
  const master = /master'?s? (?:degree|of)|\bm\.?s\.?\b|\bm\.?eng\b/i.test(text);
  if (phd && !hasNonPhdBranch && !bachelorOrLess && !master) return 'phd';
  if (master && !bachelorOrLess) return 'master';
  return 'open';
}

/**
 * Advertised comp. Only annual USD figures are read; an hourly rate or a
 * bare "competitive salary" leaves both bounds null, and a null never gates.
 */
export function compIn(text) {
  const nums = [];
  // The top of a range often drops its "$" ("$150,000-175,000"), so it is read
  // with the bottom; read alone it was lost, and the ceiling came out as $150K.
  const amount = String.raw`(\d{2,3})(?:,(\d{3})|\s?[kK])\b`;
  const re = new RegExp(String.raw`\$\s?${amount}(?:\s*(?:-|–|—|to)\s*\$?\s?${amount})?`, 'g');
  const value = (head, tail) => (tail ? Number(`${head}${tail}`) : Number(head) * 1000);
  let m;
  while ((m = re.exec(text))) {
    for (const n of [value(m[1], m[2]), m[3] ? value(m[3], m[4]) : NaN]) {
      if (n >= 40_000 && n <= 800_000) nums.push(n);
    }
  }
  if (!nums.length) return { low: null, high: null };
  return { low: Math.min(...nums), high: Math.max(...nums) };
}

export function remoteIn(text) {
  if (/fully remote|100% remote|remote[- ](?:first|friendly|eligible)|work from anywhere|telework/i.test(text)) return 'remote';
  if (/hybrid/i.test(text)) return 'hybrid';
  if (/on[- ]?site|in[- ]?office|in the office \d|relocat/i.test(text)) return 'onsite';
  return '';
}

/** The location recorded for a LinkedIn posting whose description says the job is remote. */
export const REMOTE_ROLE = 'Remote - US';

/**
 * The largest travel share a description states, in percent. A sentence that
 * says "no travel" reads 0 and "minimal travel" with no number reads 10; a
 * description that never mentions travel reads null. Scoped to sentences that
 * name travel so a 401(k) match elsewhere is never read as a travel share.
 */
export function travelIn(text) {
  let max = null;
  for (const s of String(text || '').split(/[.\n;•]/)) {
    if (!/travel/i.test(s)) continue;
    for (const m of s.matchAll(/(\d{1,3})\s*%/g)) if (Number(m[1]) <= 100) max = Math.max(max ?? 0, Number(m[1]));
    if (max === null && /\bno travel|travel (?:is )?not required/i.test(s)) max = 0;
    if (max === null && /\b(?:minimal|occasional|limited|infrequent|light|rare)\s+travel/i.test(s)) max = 10;
  }
  return max;
}

/** Reduce one description to the facts the scorer consumes. */
export function extractFacts(text, title = '') {
  const branches = yoeBranches(text);
  const comp = compIn(text);
  return {
    yoe: yoeFloor(branches),
    degree: degreeIn(text, branches),
    clearance: clearanceIn(text),
    sector: sectorIn(text),
    comp_low: comp.low,
    comp_high: comp.high,
    remote: remoteIn(text),
    travel: travelIn(text),
    hats: hatsIn(text),
    frameworks: frameworksIn(text, title),
  };
}

// ------------------------------------------------------------------ fetching

async function get(url, headers) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { headers: { 'user-agent': DEFAULT_USER_AGENT, ...headers }, signal: c.signal });
  } finally {
    clearTimeout(t);
  }
}

/**
 * The description a client-rendered page ships as hydration data, or ''.
 * jobs.apple.com serves only nav chrome as HTML; the posting sits in
 * `window.__staticRouterHydrationData = JSON.parse("…")` under
 * loaderData.jobDetails.jobsData, which tag stripping throws away with the script.
 */
export function hydratedJobText(html) {
  const m = String(html).match(/__staticRouterHydrationData\s*=\s*JSON\.parse\(("(?:[^"\\]|\\.)*")\)/);
  if (!m) return '';
  let job;
  try { job = JSON.parse(JSON.parse(m[1]))?.loaderData?.jobDetails?.jobsData; } catch { return ''; }
  if (!job) return '';
  const parts = [job.postingTitle, job.jobSummary, job.description, job.responsibilities,
    job.minimumQualifications, job.preferredQualifications,
    ...(job.postingFooters || []).flatMap(f => (f.localizations?.en_US || []).map(l => l.content))];
  return stripHtml(parts.filter(s => typeof s === 'string').join('\n\n'));
}

/** ATS API first (structured, cheap); otherwise the public page, tags stripped. */
export async function fetchJd(url, { onStatus } = {}) {
  // The shared dispatch, not a private copy: it follows the Greenhouse embed
  // redirect to the board API, and reads SmartRecruiters, Workable and Zoho,
  // none of which a bare res.json() on the resolver's URL can.
  const api = await fetchJdViaKnownApi(url, Infinity, TIMEOUT_MS).catch(() => null);
  if (api?.text.length >= 300) return api.text;
  const gh = greenhouseEmbed(url);
  if (gh) {
    try {
      const res = await get(gh, { accept: 'application/json' });
      if (res.ok) {
        const text = stripHtml((await res.json())?.content || '');
        if (text.length >= 300) return text;
      }
    } catch { /* fall through to the page */ }
  }
  try {
    const res = await get(url, { accept: 'text/html' });
    onStatus?.(res.status);
    if (!res.ok) return '';
    const html = await res.text();
    const hydrated = hydratedJobText(html);
    const text = hydrated.length >= 300 ? hydrated : stripHtml(html);
    return text.length >= 400 ? text : '';
  } catch {
    return '';
  }
}

// --------------------------------------------------------------- browser read

// A minority of postings never put the description in the HTML the fetch above
// receives. iCIMS renders it in a second frame; a few hydrate it client-side.
// A headless read is the only way to see those, so it runs as a second pass
// over the rows that came back empty — never as the first attempt, because it
// costs about a second per page against fifty milliseconds for a fetch.
//
// The guard matters more than the read: a retired posting still answers, with
// a generic "no longer available" page that is long enough to pass every
// length test and parses into confident nonsense. Only a 200 is a description.
const BROWSER_CONCURRENCY = 3;
// A context keeps the HTTP cache, cookies, storage and service workers of every
// site it has visited, in memory, for as long as it lives; the first 5544-row
// run was killed by the OS for low memory in this pass. Fifty pages costs one
// context setup (tens of ms) per ~50 s of page loads, so the overhead is noise.
// ponytail: a fixed page count, not a memory reading. If a run still runs out,
// recycle on the browser's RSS instead.
const PAGES_PER_CONTEXT = 50;

/** Location from schema.org JSON-LD, else the "{Title} in {Place} | …" title. */
export function locationFromTitle(title = '') {
  const m = title.match(/\bin ([^|]+?)\s*\|/);
  return m ? m[1].trim() : '';
}

export async function readPage(ctx, url) {
  const page = await ctx.newPage();
  // goto and the idle wait are the only calls here with timeouts of their own.
  // Closing the page rejects whatever frame read is still pending, so a page
  // that wedges after load costs this one row instead of stalling the pass.
  const deadline = setTimeout(() => page.close().catch(() => {}), TIMEOUT_MS * 3);
  try {
    const res = await page.goto(url, { waitUntil: 'load', timeout: TIMEOUT_MS * 2 });
    if (!res || res.status() !== 200) return { text: '', location: '' };
    // Idle is a grace period for late hydration, not a condition of the read:
    // a page that polls analytics forever (Ceros on an iCIMS board) never goes
    // idle, and waiting on it in goto threw away a fully loaded description.
    await page.waitForLoadState('networkidle', { timeout: TIMEOUT_MS / 3 }).catch(() => {});
    // The description can be in any frame; the longest one is it.
    let text = '';
    for (const f of page.frames()) {
      const t = stripHtml(await f.content().catch(() => ''));
      if (t.length > text.length) text = t;
    }
    const ld = await page.evaluate(() => {
      for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        let j;
        try { j = JSON.parse(s.textContent); } catch { continue; }
        for (const o of [j, ...(j['@graph'] || [])]) {
          const jl = Array.isArray(o?.jobLocation) ? o.jobLocation[0] : o?.jobLocation;
          const a = jl?.address;
          if (a) return [a.addressLocality, a.addressRegion].filter(Boolean).join(', ');
        }
      }
      return '';
    }).catch(() => '');
    return {
      text: text.length >= 400 ? text : '',
      location: ld || locationFromTitle(await page.title().catch(() => '')),
    };
  } catch {
    return { text: '', location: '' };
  } finally {
    clearTimeout(deadline);
    await page.close().catch(() => {});
  }
}

/**
 * Read every url with a browser, handing each result to onEach as it lands.
 * Nothing is collected here: holding every page's text until the pass ends is
 * memory proportional to the backlog, and the caller already writes each one out.
 */
export async function browserPass(urls, onEach = () => {}, { concurrency = BROWSER_CONCURRENCY, gapMs = 0 } = {}) {
  if (!urls.length) return;
  const { chromium } = await import('playwright');
  const browser = await launchHeadless(chromium);
  try {
    const queue = [...urls];
    // A context per worker, so a recycle never closes another worker's page in
    // the middle of its read. browser.close() below disposes whichever are open.
    await Promise.all(Array.from({ length: concurrency }, async () => {
      let ctx = null;
      for (let url = queue.shift(), n = 0; url; url = queue.shift(), n++) {
        if (n % PAGES_PER_CONTEXT === 0) {
          await ctx?.close().catch(() => {});
          ctx = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);
        }
        if (n && gapMs) await sleep(gapMs);
        onEach(url, await readPage(ctx, url));
      }
    }));
  } finally {
    await browser.close().catch(() => {});
  }
}

// ------------------------------------------------------------------- runtime


function loadFacts() {
  if (!existsSync(FACTS)) return new Map();
  const lines = readFileSync(FACTS, 'utf-8').split(/\r?\n/).filter(Boolean);
  const cols = lines[0].split('\t');
  return new Map(lines.slice(1).map(l => {
    const c = l.split('\t');
    const row = Object.fromEntries(cols.map((k, i) => [k, c[i] ?? '']));
    return [row.url, row];
  }));
}

function writeFacts(map) {
  const out = [FACT_COLUMNS.join('\t')];
  for (const row of map.values()) out.push(FACT_COLUMNS.map(k => String(row[k] ?? '')).join('\t'));
  // Rewritten every 25 rows of a run that can be killed at any point (the OS,
  // the stall watchdog, Task Scheduler). A plain write caught mid-flight leaves
  // a truncated cache, and every row it lost is fetched again next run; the
  // rename leaves either the old file or the new one.
  writeFileAtomic(FACTS, out.join('\n') + '\n');
}

const KNOWN_FLAGS = ['--limit', '--refresh', '--reparse', '--stale', '--retry-unread',
  '--no-browser', '--skip', '--linkedin', '--self-test', '--help', '-h'];
const VALUE_FLAGS = ['--limit', '--stale', '--skip', '--linkedin'];

const USAGE = `Usage:
  node enrich-jd.mjs                 fetch everything not already cached
  node enrich-jd.mjs --limit 20      first N uncached rows (sample a run)
  node enrich-jd.mjs --refresh       ignore the cache
  node enrich-jd.mjs --reparse       re-extract from the cache, no network
  node enrich-jd.mjs --stale 30      re-fetch only facts older than N days
  node enrich-jd.mjs --retry-unread  give rows recorded ok=0 another read
  node enrich-jd.mjs --no-browser    fetch only, skip the browser pass
  node enrich-jd.mjs --skip linkedin.com   leave these hosts unread (comma list)
  node enrich-jd.mjs --linkedin 40   read at most N LinkedIn rows, newest first
  node enrich-jd.mjs --self-test     extraction checks, no network
  node enrich-jd.mjs --help|-h       print this usage block and exit`;

function usageError(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

/** A count flag's value, null when absent; anything but a positive integer is a usage error. */
function countFlag(argv, flag) {
  if (!hasFlag(argv, flag)) return null;
  const n = safeIntFlag(flagValue(argv, flag), 0);
  return n > 0 ? n : usageError(`${flag} needs a positive whole number, got "${flagValue(argv, flag)}"`);
}

/**
 * argv -> options, exiting before any read or write on a flag it cannot honour.
 * Every value flag here used to be read with indexOf, which never sees
 * `--skip=linkedin.com`: the value was dropped and LinkedIn read unpaced, the
 * one thing --skip exists to prevent (see lib/cli-flags.mjs).
 */
export function parseFlags(argv) {
  validateFlags(argv, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  const skip = String(flagValue(argv, '--skip') ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  // requireOperand rejects `--skip=` but not `--skip=,`, which splits to no
  // hosts, and an empty list skips nothing.
  if (hasFlag(argv, '--skip') && !skip.length) usageError('--skip needs at least one host');
  return {
    selfTest: hasFlag(argv, '--self-test'),
    refresh: hasFlag(argv, '--refresh'),
    // --reparse re-runs extraction over what is already cached, with no network
    // at all. Every rule change below wants this, not a re-fetch.
    reparse: hasFlag(argv, '--reparse'),
    retryUnread: hasFlag(argv, '--retry-unread'),
    noBrowser: hasFlag(argv, '--no-browser'),
    limit: countFlag(argv, '--limit') ?? Infinity,
    staleDays: countFlag(argv, '--stale'),
    linkedIn: countFlag(argv, '--linkedin'),
    skip,
  };
}

async function main() {
  const { selfTest: runSelfTest, refresh, reparse, retryUnread, noBrowser, limit, staleDays, skip, linkedIn } =
    parseFlags(process.argv.slice(2));
  if (runSelfTest) return selfTest();
  // --stale re-reads postings whose facts were captured more than N days ago.
  // A posting can be edited after it is published — a comp range added, a
  // clearance line changed — and nothing else in this script ever re-reads one.
  const staleBefore = staleDays
    ? localToday(new Date(Date.now() - staleDays * 86400000))
    : null;

  mkdirSync(CACHE, { recursive: true });
  const facts = loadFacts();
  const rows = parsePendingRows(readFileSync(join(DATA_ROOT, 'data/pipeline.md'), 'utf-8'))
    .filter(r => /^https?:/.test(r.url || ''));
  const isStale = url => staleBefore && (facts.get(url)?.fetched || '') < staleBefore;
  // A row recorded ok=0 is never retried on its own — a posting that could not
  // be read once usually cannot be read again, and a retry costs a fetch every
  // run. --retry-unread is how a new reader (the browser pass) gets a shot at
  // the backlog it was written for.
  //
  // The scheduled run passes --linkedin 40: LinkedIn's guest endpoint is rate
  // limited and shared with the scan and liveness reads, so reading every new
  // card there would throttle the source that feeds most of the pipeline. Rows
  // past the budget are left unrecorded for the next run. Any run reads LinkedIn
  // one row at a time, LINKEDIN_GAP_MS apart, and stops at the first refusal
  // (see the lanes below).
  const todo = rows
    .filter(r => !skipsHost(r.url, skip))
    .filter(r => refresh || reparse || !facts.has(r.url) || isStale(r.url)
      || (retryUnread && facts.get(r.url)?.ok !== '1'))
    .slice(0, limit);
  const today = localToday();
  let done = 0, ok = 0;

  const record = (r, text, location = '') => {
    const f = text ? extractFacts(text, r.title || '') : {};
    facts.set(r.url, {
      url: r.url,
      ok: text ? '1' : '0',
      yoe: f.yoe ?? '',
      degree: f.degree ?? '',
      clearance: f.clearance ?? '',
      sector: f.sector ?? '',
      comp_low: f.comp_low ?? '',
      comp_high: f.comp_high ?? '',
      remote: f.remote ?? '',
      travel: f.travel ?? '',
      hats: (f.hats || []).join(','),
      frameworks: (f.frameworks || []).join(','),
      // A reparse is not a fetch, so it keeps the staleness clock where it was.
      fetched: (reparse && facts.get(r.url)?.fetched) || today,
      // Only ever set by the browser pass — the fetch path never sees a
      // rendered page. The pipeline row's own location still wins downstream,
      // except over REMOTE_ROLE: LinkedIn posts a remote job once per city.
      location: location || (skipsHost(r.url, ['linkedin.com']) && isRemoteRole(text) ? REMOTE_ROLE : '') || facts.get(r.url)?.location || '',
    });
  };

  // Not every read here can time out: a response body can stop mid-stream after
  // the fetch timeout is cleared, and readPage's deadline only helps while the
  // browser itself still answers. The first full backfill stopped mid browser
  // pass and sat at zero CPU overnight, and alert.cmd waits on this process
  // before it mails. So a run that finishes no row for STALL_MS keeps every fact
  // recorded so far and exits non-zero, which alert.cmd logs before carrying on.
  let stall;
  const progress = () => {
    clearTimeout(stall);
    stall = setTimeout(() => {
      writeFacts(facts);
      console.error(`enrich-jd: no row finished in ${STALL_MS / 1000}s, stopping; facts so far kept`);
      process.exit(1);
    }, STALL_MS).unref();
  };
  progress();

  // LinkedIn rows take one lane of their own, paced; everything else shares
  // the pool. Both lanes run at once, so the pacing costs the run no time
  // beyond the LinkedIn rows themselves.
  const onLinkedIn = r => skipsHost(r.url, ['linkedin.com']);
  const queue = todo.filter(r => !onLinkedIn(r));
  let linkedQueue = todo.filter(onLinkedIn);
  if (linkedIn && !reparse) {
    // The id grows with time, so the newest postings are read first.
    const id = r => Number(/(\d{6,})\D*$/.exec(r.url.split('?')[0])?.[1] ?? 0);
    const backingOff = existsSync(LINKEDIN_BACKOFF_FILE) && Date.now() - statSync(LINKEDIN_BACKOFF_FILE).mtimeMs < LINKEDIN_BACKOFF_MS;
    linkedQueue = backingOff ? [] : linkedQueue.sort((a, b) => id(b) - id(a)).slice(0, linkedIn);
    if (backingOff) process.stderr.write('LinkedIn refused a read within the last 6 hours; none read this run\n');
  }
  let lastLinked = 0, throttled = false;
  const one = async r => {
    const file = jdCacheFile(r.url);
    // --reparse reads the cache however old it is. A row with no cached text
    // keeps the facts it already has: recording it would overwrite them with ok=0.
    let text = (reparse || (!refresh && !isStale(r.url))) && existsSync(file) ? readFileSync(file, 'utf-8') : '';
    if (!text && !reparse) {
      if (onLinkedIn(r)) {
        const wait = lastLinked + LINKEDIN_GAP_MS - Date.now();
        if (wait > 0) await sleep(wait);
        lastLinked = Date.now();
      }
      text = await fetchJd(r.url, { onStatus: s => { throttled ||= onLinkedIn(r) && THROTTLED.has(s); } });
      if (text) writeFileAtomic(file, text);
      // A refusal says nothing about the posting. Recording it as ok=0 would
      // retire the row for good, so it stays unread for a later run.
      if (throttled && onLinkedIn(r) && !text) {
        linkedQueue.length = 0;
        writeFileSync(LINKEDIN_BACKOFF_FILE, '');
        process.stderr.write('LinkedIn refused a read; the rest wait for a later run\n');
        return;
      }
    }
    // Nor does reparse record a row it has never read: ok=0 would retire it
    // before any fetch had a go.
    if (text || !reparse) record(r, text);
    progress();
    if (text) ok++;
    if (++done % 25 === 0) { writeFacts(facts); process.stderr.write(`${done}/${todo.length}\n`); }
  };
  await Promise.all([
    (async () => { for (let r = linkedQueue.shift(); r; r = linkedQueue.shift()) await one(r); })(),
    ...Array.from({ length: CONCURRENCY }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) await one(r);
    }),
  ]);

  writeFacts(facts);

  // Second pass: everything the fetch path could not read, read with a browser.
  // --reparse stays offline, so it never gets here.
  // A budgeted or refused LinkedIn lane gets no browser reads: they are the same
  // host, and rows it left unread are not failures.
  let browsed = 0, located = 0;
  const blind = reparse || noBrowser
    ? []
    : todo.filter(r => facts.get(r.url)?.ok !== '1' && !(onLinkedIn(r) && (linkedIn || throttled)));
  if (blind.length) {
    process.stderr.write(`browser pass: ${blind.length} unread\n`);
    const byUrl = new Map(blind.map(r => [r.url, r]));
    let seen = 0;
    const onRead = (url, { text, location }) => {
      if (text) { writeFileAtomic(jdCacheFile(url), text); browsed++; }
      if (location) located++;
      record(byUrl.get(url), text, location);
      progress();
      if (++seen % 25 === 0) { writeFacts(facts); process.stderr.write(`browser ${seen}/${blind.length}\n`); }
    };
    await Promise.all([
      browserPass(blind.filter(r => !onLinkedIn(r)).map(r => r.url), onRead),
      browserPass(blind.filter(onLinkedIn).map(r => r.url), onRead, { concurrency: 1, gapMs: LINKEDIN_GAP_MS }),
    ]);
    writeFacts(facts);
  }
  clearTimeout(stall);

  console.log(JSON.stringify({
    pending: rows.length, attempted: todo.length, fetched: ok,
    browser_attempted: blind.length, browser_read: browsed, locations: located,
    cached: readdirSync(CACHE).length, facts: facts.size,
  }, null, 1));
}

function selfTest() {
  const assert = (cond, msg) => { if (!cond) { console.error(`FAIL ${msg}`); process.exitCode = 1; } };
  const ngc = 'Must have a Bachelor’s degree in a STEM discipline and 14 or more years of experience OR a Master’s degree and 12 or more years OR a PhD in a STEM discipline and 9 years. Must have an active Secret clearance and eligibility for TS/SCI.';
  const b = yoeBranches(ngc);
  assert(b.some(x => x.degree === 'bachelor' && x.years === 14), 'BS branch');
  assert(b.some(x => x.degree === 'phd' && x.years === 9), 'PhD branch');
  assert(yoeFloor(b) === 12, `best satisfiable branch is MS+12, got ${yoeFloor(b)}`);
  // Eligibility asked for passes as obtainable (2476dfef1), and still outranks the Secret it requires.
  assert(clearanceIn(ngc) === 'ts_sci_obtainable', 'TS/SCI eligibility beats the bare Secret mention');
  assert(clearanceIn('Active Secret clearance required') === 'secret', 'plain Secret');
  assert(clearanceIn('No clearance needed') === 'none', 'no clearance');
  // Required, ability to obtain, not required.
  for (const s of ['Active TS/SCI clearance required.', 'Must hold a Top Secret clearance.',
    'Current TS/SCI Clearance with active or ability to obtain CI Polygraph is required',
    'Citizen with an active TS/SCI with CI poly (or willingness to obtain a CI poly)',
    'Ability to obtain a Secret clearance on day one; an active TS/SCI is required by year two.',
    'Ability to obtain a polygraph and hold an active TS/SCI']) {
    assert(clearanceIn(s) === 'ts_sci', `held on day one: ${s}`);
  }
  for (const s of ['Ability to obtain TS/SCI', 'Must be eligible to obtain and maintain a U.S. Government Top Secret clearance.',
    'TS/SCI obtainable', 'Must be able to obtain and hold a TS/SCI', 'Clearance Level Must Be Able to Obtain:\nTop Secret/SCI',
    'Active Secret or Top Secret security clearance, or the ability to obtain one',
    'active Secret DoD security clearance with the ability to attain a Top Secret']) {
    assert(clearanceIn(s) === 'ts_sci_obtainable', `sponsorable: ${s}`);
  }
  for (const s of ['No clearance required.', 'No security clearance is required', 'A TS/SCI clearance is not required.',
    'This role does not require a security clearance.']) {
    assert(clearanceIn(s) === 'none', `not required: ${s}`);
  }

  // The two boilerplate blocks that would otherwise mark every US posting as
  // government work, and the phrasings that genuinely are.
  assert(sectorIn('We consider all qualified applicants in accordance with federal, state, and local laws. Employees receive 11 federal holidays.') === 'none',
    'EEO and holiday boilerplate is not government work');
  assert(sectorIn('Support a government agency modernizing its case-management system.') === 'gov', 'government agency customer');
  assert(sectorIn('Deliver public sector solutions across state and local government.') === 'gov', 'public sector');
  assert(sectorIn('Work with DoD program offices under an IDIQ contract vehicle.') === 'gov', 'DoD and contract vehicle');
  assert(sectorIn('Take the platform through FedRAMP authorization.') === 'gov', 'FedRAMP compliance regime');
  assert(sectorIn('Build a React design system for our e-commerce checkout.') === 'none', 'a commercial posting stays commercial');
  // The false positives a first pass over 458 real descriptions produced.
  assert(sectorIn('Microsoft is a Federal Government contractor subject to Section 4212 of the Vietnam Era Veterans Act.') === 'none',
    'the protected-veteran block is not government work');
  assert(sectorIn('a campaign badge authorized under the laws administered by the Department of Defense') === 'none',
    'the campaign-badge notice is not a DoD customer');
  assert(sectorIn('Industries - Financial Services - Public Sector - Healthcare & Life Sciences - Retail') === 'none',
    'an industry picker in the page nav is chrome, not the job');
  assert(sectorIn('Know Your Rights: see https://www.eeoc.gov/ and https://www.dol.gov/ofccp') === 'none',
    'an EEO compliance link is not a government customer');

  const ux = 'Own user research and wireframes, build the design system in Figma, ship React and TypeScript components, and drive AI adoption with LLM demos to customers.';
  const hats = hatsIn(ux);
  assert(hats.length === 3, `three hats, got ${hats.join(',')}`);
  assert(hatsIn('Manage the quarterly financial model in Excel and SQL.').length === 0, 'finance JD fires no hats');
  assert(hatsIn('We use Figma.').length === 0, 'one term is not a hat');
  const pal = hatsIn('Develop and maintain Workshop applications and Ontology objects in Palantir Foundry, write Python transforms, and build AIP Logic functions with machine learning teams.');
  assert(pal.includes('developer') && pal.includes('ai_advocate'), `a Foundry build req is developer + AI advocate, got ${pal.join(',')}`);
  assert(!hatsIn('Facilitate stakeholder workshops and document the REST API with Python examples.').includes('developer'),
    'a facilitation workshop is not a Foundry build term');

  assert(hatsIn('Build ServiceNow Next Experience workspaces in UI Builder and wire them to a REST API.').includes('developer'), 'a ServiceNow UI Builder req is developer');
  assert(hatsIn('Configure BMC Helix ITSM and extend it in Innovation Studio through its REST API.').includes('developer'), 'a Helix build req is developer');
  assert(!hatsIn('The CSM owns renewals, reads the API docs and reports in Python.').includes('developer'), 'a customer success manager is not a ServiceNow build term');
  assert(!hatsIn('Visit our innovation studio and try the self-service portal. REST API and Python a plus.').includes('developer'), 'ordinary portal and studio wording is not a build term');

  assert(frameworksIn('experience with ServiceNow ITSM').includes('servicenow'), 'servicenow');
  assert(frameworksIn('nothing here', 'BMC Helix Developer').includes('helix'), 'helix');
  assert(!frameworksIn('nothing here', 'Scientist, Helix Genomics').includes('helix'), 'a company called Helix is not the platform');
  assert(travelIn('Travel up to 25% to customer sites. We match 401(k) at 4%.') === 25, 'travel share, not the 401(k) match');
  assert(travelIn('Travel: 10-20% domestic.') === 20, 'a range reads its top');
  assert(travelIn('This role requires no travel.') === 0, 'no travel');
  assert(travelIn('Occasional travel to Austin HQ.') === 10, 'minimal travel with no number');
  assert(travelIn('Hybrid, three days in office.') === null, 'silent on travel');
  assert(!frameworksIn('nothing here', 'AI Developer (Azure AI Foundry)').includes('foundry'), 'Azure AI Foundry is not Palantir');
  assert(frameworksIn('nothing here', 'Palantir Foundry Developer').includes('foundry'), 'Palantir Foundry in the title');
  assert(frameworksIn('x'.repeat(900) + ' we sync Salesforce into the warehouse').length === 0,
    'a framework named deep in the body is a data source, not the job');
  assert(frameworksIn('nothing here', 'Senior Salesforce Developer').includes('salesforce'), 'framework in the title');
  const emb = frameworksIn('Own board bring-up, U-Boot and the BSP for our Yocto-based embedded Linux images, plus FreeRTOS on bare-metal Cortex-M4 parts (PIC32, CI/CD in GitLab).');
  for (const k of ['bring_up', 'bootloader', 'bsp', 'yocto', 'embedded_linux', 'freertos', 'cortex_m', 'microchip', 'ci_cd']) {
    assert(emb.includes(k), `embedded framework ${k}`);
  }
  assert(!frameworksIn('We bring up new ideas weekly.').includes('bring_up'), '"bring up" with a space is ordinary English');
  assert(degreeIn('PhD in Machine Learning required.', []) === 'phd', 'phd-only');
  assert(degreeIn('PhD or Bachelor’s with equivalent experience', []) === 'open', 'phd with a BS alternative');
  assert(compIn('The range is $120,000 - $185,000 per year.').high === 185000, 'comp high');
  assert(compIn('$95k to $130K').low === 95000, 'k-suffix comp');
  assert(compIn('Competitive salary and equity').low === null, 'no comp published');

  const B = ['coinbase', 'pinterest', 'dropbox'];
  assert(greenhouseEmbed('https://www.pinterestcareers.com/jobs/?gh_jid=7684636', B)
    === 'https://boards-api.greenhouse.io/v1/boards/pinterest/jobs/7684636', 'embedded Greenhouse board');
  assert(greenhouseEmbed('https://evil.example.com/x?gh_jid=1', B) === null, 'an unknown host resolves to no board');
  assert(greenhouseEmbed('https://www.coinbase.com/careers/positions/8?gh_jid=../x', B) === null, 'a non-numeric job id is refused');

  assert(locationFromTitle('UI/UX Developer / Active Secret in Scott AFB, Illinois | Careers at Peraton')
    === 'Scott AFB, Illinois', 'location out of an iCIMS page title');
  assert(locationFromTitle('Software Engineer') === '', 'a title with no location yields none');

  assert(skipsHost('https://www.linkedin.com/jobs/view/1', ['linkedin.com']), 'a subdomain is skipped');
  assert(skipsHost('https://linkedin.com/jobs/view/1', ['linkedin.com']), 'the bare host is skipped');
  assert(!skipsHost('https://notlinkedin.com/x', ['linkedin.com']), 'a suffix that is not a subdomain is read');
  assert(!skipsHost('not a url', ['linkedin.com']), 'an unparseable url is never skipped');

  if (!process.exitCode) console.log('enrich-jd self-test OK');
}

if (isMainModule(import.meta.url)) await main();
