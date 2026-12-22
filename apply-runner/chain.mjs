#!/usr/bin/env node
/**
 * The unattended half of one-tap applying. Fork-only, like run.mjs.
 *
 *   node apply-runner/chain.mjs daily [--dry-run]   runner.mjs apply-prep, the tail of each alert run
 *   node apply-runner/chain.mjs drain               runner.mjs apply, started by /review's approve
 *
 * daily picks the top pending postings by cb score, checks they are live, has the
 * local dashboard evaluate them (/api/run, the reviewed read-only worker), tailors
 * the ones scoring >= 4.0 (/api/prepare), builds a packet with `run.mjs prep`, and
 * mails the count with the /review link.
 * `run.mjs prep` parks a packet the evaluation does not back (verdict-hold.mjs),
 * so it reaches /review as "Apply by hand" and cannot be approved. It then drains.
 *
 * drain submits each approval in data/apply-approvals.jsonl (written by the
 * approve route) that has no outcome yet, through `run.mjs submit`, which
 * re-checks the approval hash itself.
 *
 * Every step appends one line to data/apply-ledger.jsonl. The daily caps
 * (apply.daily in config/profile.yml) count from it by local day, and a URL
 * with a final line in it is never picked again. A run that never reached a
 * worker (dashboard down, CLI usage limit) is not final and costs no cap; an
 * uncertain liveness check is final only on its third strike.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { atsVendorOf, KNOWN_ATS_VENDORS } from "../ats-vendor.mjs";
import { buildModel } from "../build-artifact.mjs";
import { sendRaw } from "../gmail-send.mjs";
import { isMainModule } from "../lib/is-main-module.mjs";
import { localToday } from "../lib/local-today.mjs";
import { encodeMime, loadConfig, toBase64Url } from "../notify-email.mjs";
import { getCareerOpsRoot, getProfilePath } from "../path-resolver.mjs";
import { classify, employerTags, featuresFor } from "../lib/posting-class.mjs";
import { LEARNED_FILE, loadMatrix } from "../lib/posting-matrix.mjs";
import { priorityFor } from "../lib/posting-priority.mjs";
import { withPipelineLock } from "../pipeline-lock.mjs";
import { readApplyProfile } from "../web/src/lib/apply/blank-unknown.mjs";
import { tailnetHost } from "../web/src/lib/tailnet-host.mjs";

const CODE = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "usage: node apply-runner/chain.mjs daily [--dry-run]\n       node apply-runner/chain.mjs drain";
export const DEFAULT_CAPS = { evaluations: 5, packets: 3, submits: 3 };
const APPLY_MIN = 4.0;
const PER_COMPANY = 2;
const WEB = process.env.CAREER_OPS_WEB_URL || "http://127.0.0.1:3000";

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function appendJsonl(file, entry) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** apply.daily from the profile over the defaults; a bad value keeps the default. */
export function capsFrom(profile) {
  const daily = profile?.apply?.daily ?? {};
  return Object.fromEntries(
    Object.entries(DEFAULT_CAPS).map(([k, v]) => [k, Number.isInteger(daily[k]) && daily[k] >= 0 ? daily[k] : v]),
  );
}

// The CLI refused before doing any work, or the dashboard never started a
// worker. 422 is a truncated JD: the posting's own problem, so it stays final.
const LIMIT_RE = /hit your .*limit|usage limit|rate limit|too many requests/i;
const NO_WORKER_RE = /ECONNREFUSED|ECONNRESET|socket hang up|answered (?!422)\d{3}/;
const UNCERTAIN_TRIES = 3;

/** A failed evaluate or tailor run that never reached a worker: it spent nothing, so it is retried. */
export const retryable = (e) =>
  (e.stage === "evaluate" || e.stage === "tailor") && /^failed: /.test(e.outcome ?? "") && (LIMIT_RE.test(e.outcome) || NO_WORKER_RE.test(e.outcome));

/**
 * Lines that count toward a cap. A submit line with `clicked: false` was
 * refused before the click; one without the field (older or hand-written)
 * counts, so the cap fails closed.
 */
export const usedToday = (ledger, stage, day) => ledger.filter((e) => e.stage === stage && e.day === day && e.clicked !== false && !retryable(e)).length;

/**
 * URLs never picked again: any line but a retryable one, and uncertain
 * liveness on its UNCERTAIN_TRIES-th strike. Lines after the report (gate,
 * tailor, prep) stay final: buildModel matches the tracker on the exact
 * company and title, so an evaluated posting can still look pending.
 * ponytail: the strike count is the ceiling for a URL that is always
 * uncertain; picks are not backfilled, so each strike costs a pick slot.
 */
export function excludedUrls(ledger) {
  const strikes = new Map();
  const out = new Set();
  for (const e of ledger) {
    if (!e.url || retryable(e)) continue;
    if (e.stage === "liveness" && e.outcome === "uncertain") {
      strikes.set(e.url, (strikes.get(e.url) ?? 0) + 1);
      if (strikes.get(e.url) < UNCERTAIN_TRIES) continue;
    }
    out.add(e.url);
  }
  return out;
}

/** check-liveness.mjs exits 1 for expired and uncertain alike; only its Results line tells them apart. */
export function livenessVerdict(output, code) {
  if (code === 0) return "active";
  return /^Results: .*\b[1-9]\d* expired\b/m.test(output) ? "expired" : "uncertain";
}

/**
 * Whether a URL is the employer's own applicant tracking system (or a
 * Greenhouse embed on its careers page). Anything else, a job board or talent
 * network included, is an unconfirmed listing until the employer lists it, and
 * an unattended run cannot make that judgement (AGENTS.md "Aggregator Listings").
 */
export function isEmployerAts(url) {
  if (KNOWN_ATS_VENDORS.includes(atsVendorOf(url))) return true;
  try {
    return new URL(url).searchParams.has("gh_jid");
  } catch {
    return false;
  }
}

/**
 * Today's evaluation picks: pending, scored, not blocked, never in the ledger,
 * on an employer ATS, at most PER_COMPANY per company inside the picks only.
 *
 * With a posting matrix, the order is its expected-value priority, with cb
 * standing in for the 1-5 Global the posting does not have yet (0-100 onto
 * 1-5). Only the company name feeds the matrix: cb already prices freshness
 * and reposts, so passing age or repost counts would count them twice.
 * Employer-tier tags (halo, growth) are context only, Alan's call of
 * 2026-12-12: they are left out of the priority, so every row shares the
 * employer prior, and ride along on each pick as `tier`. The agency tag still
 * counts. Without a matrix, highest cb first.
 */
export function selectPostings(rows, { exclude = new Set(), limit, perCompany = PER_COMPANY, employerAts = isEmployerAts, matrix } = {}) {
  const perCo = new Map();
  const picks = [];
  const eligible = rows.filter((r) => r.status === "pending" && r.cb > 0 && !r.gate && r.u && !exclude.has(r.u) && employerAts(r.u));
  const ranked = (matrix
    ? eligible.map((r) => ({
        ...r,
        tier: employerTags(r.c, matrix),
        prio: priorityFor(classify(featuresFor({ company: r.c }, matrix).filter((f) => matrix.signals[f]?.group !== "employer_tier"), matrix), 1 + r.cb / 25, matrix),
      }))
    : eligible
  ).sort((a, b) => (b.prio ?? 0) - (a.prio ?? 0) || b.cb - a.cb);
  for (const r of ranked) {
    if (picks.length >= limit) break;
    const co = String(r.c ?? "").trim().toLowerCase();
    if ((perCo.get(co) ?? 0) >= perCompany) continue;
    perCo.set(co, (perCo.get(co) ?? 0) + 1);
    picks.push(r);
  }
  return picks;
}

/** **Score:** and **Legitimacy:** off an evaluation report. */
export function reportVerdict(markdown) {
  const score = Number(markdown.match(/^\*\*Score:\*\*\s*([\d.]+)/m)?.[1]);
  const legitimacy = markdown.match(/^\*\*Legitimacy:\*\*\s*(.+?)\s*$/m)?.[1] ?? "";
  return { score: Number.isFinite(score) ? score : null, legitimacy };
}

export const passesGate = ({ score, legitimacy }) => score != null && score >= APPLY_MIN && !/suspicious/i.test(legitimacy);

/**
 * Approvals the drain still owes a submit, oldest first, one per report and
 * hash. A line that clicked, or does not say, settles the key for good. A line
 * refused before the click settles only the approvals made up to then, so a
 * fresh one from /review runs again. Nothing is retried without that tap.
 */
export function pendingApprovals(approvals, ledger) {
  const refusedAt = new Map();
  const clicked = new Set();
  for (const e of ledger) {
    if (e.stage !== "submit") continue;
    const key = `${e.report}:${e.hash}`;
    if (e.clicked === false && e.at) refusedAt.set(key, e.at);
    else clicked.add(key);
  }
  const seen = new Set();
  return approvals.filter((a) => {
    const key = `${a.report}:${a.hash}`;
    if (clicked.has(key) || (refusedAt.has(key) && !(a.at > refusedAt.get(key))) || seen.has(key) || !/^[0-9a-f]{64}$/.test(a.hash ?? "") || !Number.isInteger(a.report)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The last `ok:` / `parked:` line of a run.mjs child, plus any `warn:` lines,
 * and whether it reached the submit click (an `error:` can fall either side).
 */
export function runOutcome(output, code) {
  const lines = output.split(/\r?\n/);
  const last = lines.filter((l) => /^(ok|parked): /.test(l)).pop();
  const warn = lines.filter((l) => l.startsWith("warn: ")).map((l) => l.slice(6));
  const clicked = lines.some((l) => l.startsWith("clicking: "));
  if (code === 0) return { outcome: "ok", warn, clicked };
  if (code === 2 && last?.startsWith("parked: ")) return { outcome: `parked: ${last.slice(8)}`, warn, clicked };
  return { outcome: `error: ${lines.filter(Boolean).pop() ?? `exit ${code}`}`.slice(0, 300), warn, clicked };
}

function runChild(args) {
  const r = spawnSync(process.execPath, args, { cwd: CODE, encoding: "utf8", windowsHide: true, timeout: 20 * 60_000 });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  process.stdout.write(output);
  return { code: r.status ?? 1, output };
}

/**
 * POST a dashboard route and collect its NDJSON events. node:http rather than
 * fetch: fetch's 300 s body timeout would cut a tailor worker that is silent
 * for five minutes.
 */
function postNdjson(path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, WEB), { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (buf += chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error(`${path} answered ${res.statusCode}: ${buf.slice(0, 200)}`));
        resolve(buf.split("\n").flatMap((l) => {
          try {
            return l.trim() ? [JSON.parse(l)] : [];
          } catch {
            return [];
          }
        }));
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function reviewUrl(cfg) {
  const host = tailnetHost();
  return `${host ? `https://${host}` : cfg.dashboard_url || WEB}/review`;
}

async function mail(subject, items, cfg) {
  if (!items.length || !cfg.to || cfg.enabled === false) return;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const li = items.map((i) => `<li>${esc(i)}</li>`).join("");
  const link = reviewUrl(cfg);
  const html = `<ul>${li}</ul><p><a href="${esc(link)}">${esc(link)}</a></p>`;
  try {
    await sendRaw(toBase64Url(encodeMime({ to: cfg.to, subject, html })));
  } catch (err) {
    console.error(`mail not sent: ${err.message}`);
  }
}

// A static asset, as runner.mjs probes: the home page can miss 5 s on a cold cache.
const dashboardUp = () => fetch(new URL("/icon.svg", WEB), { signal: AbortSignal.timeout(5000) }).then((r) => r.status < 500, () => false);

export async function daily({ root = getCareerOpsRoot(), dryRun = false, now = new Date(), probe = dashboardUp } = {}) {
  const ledgerFile = join(root, "data", "apply-ledger.jsonl");
  const day = localToday(now);
  const log = (entry) => appendJsonl(ledgerFile, { at: new Date().toISOString(), day, ...entry });
  const profile = readApplyProfile(root);
  // Opt-in: the alert chain calls this twice a day from the live checkout, so
  // nothing is evaluated or prepared until apply.daily exists in the profile.
  if (!dryRun && !profile?.apply?.daily) {
    console.log("apply-prep off: add apply.daily to config/profile.yml to turn it on");
    return 0;
  }
  const caps = capsFrom(profile);
  const ledger = readJsonl(ledgerFile);
  const left = caps.evaluations - usedToday(ledger, "evaluate", day);
  if (left <= 0) {
    console.log(`evaluation cap reached (${caps.evaluations} today)`);
    return dryRun ? 0 : drain({ root, now });
  }
  if (!dryRun && !(await probe())) {
    console.error(`apply-prep: dashboard at ${WEB} does not answer; nothing evaluated, picks kept for the next run`);
    await drain({ root, now });
    return 1;
  }
  const matrix = loadMatrix({ profilePath: getProfilePath(root), learnedPath: join(root, LEARNED_FILE) });
  const picks = selectPostings(buildModel({ root }).rows, { exclude: excludedUrls(ledger), limit: left, matrix });
  if (dryRun) {
    for (const p of picks) console.log(`${p.cb}\t${p.prio.toFixed(3)}\t${p.tier.join(",") || "-"}\t${p.c}\t${p.t}\t${p.u}`);
    console.log(`${picks.length} pick(s), ${left} evaluation(s) left today`);
    return 0;
  }

  const ready = [];
  for (const p of picks) {
    const base = { url: p.u, company: p.c, role: p.t, ...(p.tier.length ? { tier: p.tier } : {}) };
    const live = runChild(["check-liveness.mjs", p.u]);
    const alive = livenessVerdict(live.output, live.code);
    if (alive !== "active") {
      log({ ...base, stage: "liveness", outcome: alive });
      continue;
    }
    let report;
    let entry;
    try {
      const events = await postNdjson("/api/run", { kind: "evaluate", input: p.u, cliId: "claude" });
      report = events.find((e) => e.type === "done" && e.reportN)?.reportN;
      const err = events.find((e) => e.type === "error" || e.type === "gated");
      entry = { ...base, stage: "evaluate", report, outcome: report ? "ok" : `failed: ${err?.msg ?? err?.message ?? "no report"}`.slice(0, 300) };
    } catch (e) {
      entry = { ...base, stage: "evaluate", outcome: `failed: ${e.message}`.slice(0, 300) };
    }
    log(entry);
    // Every remaining pick would hit the same wall.
    if (retryable(entry)) break;
    if (!report) continue;
    const file = readdirReport(root, report);
    const verdict = reportVerdict(file ? readFileSync(file, "utf8") : "");
    if (!passesGate(verdict)) {
      log({ ...base, stage: "gate", report, outcome: `skip: score ${verdict.score ?? "?"}, ${verdict.legitimacy || "no legitimacy line"}` });
      continue;
    }
    if (usedToday(readJsonl(ledgerFile), "tailor", day) >= caps.packets) {
      log({ ...base, stage: "gate", report, outcome: `skip: packet cap (${caps.packets})` });
      continue;
    }
    let tailored = false;
    try {
      const events = await postNdjson("/api/prepare", { urls: [p.u], cliId: "claude" });
      tailored = events.some((e) => e.type === "item" && e.status === "prepared");
      const err = events.find((e) => e.type === "error" || (e.type === "item" && e.status === "failed"));
      entry = { ...base, stage: "tailor", report, outcome: tailored ? "ok" : `failed: ${err?.error ?? err?.msg ?? "not prepared"}`.slice(0, 300) };
    } catch (e) {
      entry = { ...base, stage: "tailor", report, outcome: `failed: ${e.message}`.slice(0, 300) };
    }
    log(entry);
    if (retryable(entry)) break;
    if (!tailored) continue;
    const prep = runChild(["apply-runner/run.mjs", "prep", "--report", String(Number(report))]);
    const { outcome } = runOutcome(prep.output, prep.code);
    log({ ...base, stage: "prep", report, outcome });
    ready.push(`${p.c}${p.tier.length ? ` [${p.tier.join(", ")}]` : ""} — ${p.t} (${verdict.score}/5${p.l ? "" : ", no location listed"}): ${outcome === "ok" ? "one tap" : `apply by hand, ${outcome}`}`);
  }
  await mail(`career-ops: ${ready.length} application${ready.length === 1 ? "" : "s"} ready to review`, ready, loadConfig(root));
  return drain({ root, now });
}

function readdirReport(root, report) {
  const dir = join(root, "reports");
  const hit = existsSync(dir) && readdirSync(dir).find((name) => Number(/^(\d+)-/.exec(name)?.[1]) === Number(report));
  return hit ? join(dir, hit) : null;
}

export async function drain({ root = getCareerOpsRoot(), now = new Date() } = {}) {
  const ledgerFile = join(root, "data", "apply-ledger.jsonl");
  const approvalsFile = join(root, "data", "apply-approvals.jsonl");
  const results = [];
  try {
    await withPipelineLock(join(root, "data", "apply-submit"), async () => {
      // Re-read after every submit: an approval tapped while one runs is picked
      // up here, since its own drain gives up on the held lock.
      for (;;) {
        const day = localToday(now);
        const ledger = readJsonl(ledgerFile);
        const next = pendingApprovals(readJsonl(approvalsFile), ledger)[0];
        if (!next) return;
        const caps = capsFrom(readApplyProfile(root));
        if (usedToday(ledger, "submit", day) >= caps.submits) {
          console.log(`submit cap reached (${caps.submits} today); approval for report ${next.report} waits for tomorrow`);
          return;
        }
        const run = runChild(["apply-runner/run.mjs", "submit", "--report", String(next.report), "--hash", next.hash]);
        const { outcome, warn, clicked } = runOutcome(run.output, run.code);
        const result = outcome === "ok" ? "submitted" : outcome;
        // Never earlier than the approval it settles: a clock stepped back would
        // leave that approval pending and this loop refilling the form.
        const at = [new Date().toISOString(), next.at ?? ""].sort().pop();
        appendJsonl(ledgerFile, { at, day, stage: "submit", report: next.report, hash: next.hash, outcome: result, clicked, ...(warn.length ? { warn } : {}) });
        results.push(`Report #${next.report}: ${result}${warn.length ? ` (${warn.join("; ")})` : ""}`);
      }
    }, { timeoutMs: 5000 });
  } catch (e) {
    if (e?.name !== "LockTimeoutError") throw e;
    console.log("another drain holds the submit lock; it re-reads approvals before it exits");
  }
  await mail(`career-ops: ${results.length} approved application${results.length === 1 ? "" : "s"} processed`, results, loadConfig(root));
  return 0;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return 0;
  }
  const dryRun = rest.includes("--dry-run");
  if (cmd === "daily" && rest.every((a) => a === "--dry-run")) return daily({ dryRun });
  if (cmd === "drain" && !rest.length) return drain();
  console.error(USAGE);
  return 1;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err?.stack ?? err);
      process.exit(1);
    },
  );
}
