/**
 * apply-runner/chain.mjs: which postings the unattended run evaluates, the
 * daily caps, the 4.0 gate, and which approvals the drain still owes a submit.
 * Pure functions only; the dashboard routes and run.mjs are not started.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMatrix } from "../lib/posting-matrix.mjs";
import { capsFrom, daily, DEFAULT_CAPS, excludedUrls, isEmployerAts, livenessVerdict, passesGate, pendingApprovals, reportVerdict, retryable, runOutcome, selectPostings, usedToday } from "../apply-runner/chain.mjs";

const row = (c, cb, extra = {}) => ({ u: `https://boards.greenhouse.io/${c}/jobs/${cb}${extra.n ?? ""}`, c, t: "Engineer", cb, status: "pending", ...extra });
const anyHost = () => true;

test("picks the highest cb first, at most two per company, within the limit", () => {
  const rows = [row("a", 50), row("a", 60), row("a", 55), row("b", 40), row("c", 45)];
  const picks = selectPostings(rows, { limit: 4, employerAts: anyHost });
  assert.deepEqual(picks.map((p) => `${p.c}${p.cb}`), ["a60", "a55", "c45", "b40"]);
});

test("the company cap only counts inside today's picks, so a capped company does not sink", () => {
  const rows = [row("a", 90), row("a", 89), row("a", 88), row("b", 10)];
  assert.deepEqual(selectPostings(rows, { limit: 3, employerAts: anyHost }).map((p) => `${p.c}${p.cb}`), ["a90", "a89", "b10"]);
});

test("with a matrix, an agency sinks below a direct employer at equal cb, and halo is context only", () => {
  const none = "C:/nonexistent-career-ops-profile.yml";
  const matrix = loadMatrix({ profilePath: none, learnedPath: none });
  const rows = [row("Robert Half", 70), row("acme", 70), row("Anthropic", 70)];
  const picks = selectPostings(rows, { limit: 3, employerAts: anyHost, matrix });
  assert.equal(picks.at(-1).c, "Robert Half");
  const [halo, plain] = ["Anthropic", "acme"].map((c) => picks.find((p) => p.c === c));
  assert.ok(Math.abs(halo.prio - plain.prio) < 1e-12, "halo moves nothing");
  assert.deepEqual(halo.tier, ["frontier_ai_lab"]);
  assert.equal(selectPostings([row("acme", 50), row("beta", 70)], { limit: 2, employerAts: anyHost, matrix })[0].c, "beta");
});

test("skips evaluated, blocked, gated, excluded and non-ATS rows", () => {
  const rows = [
    row("a", 50, { status: "evaluated" }),
    row("b", 0),
    row("c", 40, { gate: "hard stop" }),
    row("d", 30),
    row("e", 20, { u: "https://www.linkedin.com/jobs/view/1" }),
    row("f", 10),
  ];
  const picks = selectPostings(rows, { limit: 5, exclude: new Set([rows[3].u]) });
  assert.deepEqual(picks.map((p) => p.c), ["f"]);
});

test("only an employer ATS counts: job boards and talent networks wait for a person", () => {
  assert.equal(isEmployerAts("https://boards.greenhouse.io/acme/jobs/1"), true);
  assert.equal(isEmployerAts("https://jobs.ashbyhq.com/acme/1"), true);
  assert.equal(isEmployerAts("https://acme.com/careers/1?gh_jid=123"), true);
  assert.equal(isEmployerAts("https://speedrun-talent-network.com/jobs/x"), false);
  assert.equal(isEmployerAts("https://www.linkedin.com/jobs/view/1"), false);
  assert.equal(isEmployerAts("not a url"), false);
});

test("caps come from apply.daily with defaults for anything missing or malformed", () => {
  assert.deepEqual(capsFrom({}), DEFAULT_CAPS);
  assert.deepEqual(capsFrom({ apply: { daily: { evaluations: 2, packets: -1, submits: "9" } } }), { evaluations: 2, packets: 3, submits: 3 });
  const ledger = [
    { day: "2026-12-05", stage: "evaluate" },
    { day: "2026-12-05", stage: "evaluate" },
    { day: "2026-12-04", stage: "evaluate" },
    { day: "2026-12-05", stage: "tailor" },
  ];
  assert.equal(usedToday(ledger, "evaluate", "2026-12-05"), 2);
});

test("the gate passes 4.0 and up unless legitimacy is Suspicious", () => {
  const verdict = reportVerdict("# X\n\n**Score:** 4.3/5\n**URL:** https://x\n**Legitimacy:** High Confidence\n");
  assert.deepEqual(verdict, { score: 4.3, legitimacy: "High Confidence" });
  assert.equal(passesGate(verdict), true);
  assert.equal(passesGate({ score: 4.0, legitimacy: "Proceed with Caution" }), true);
  assert.equal(passesGate({ score: 3.9, legitimacy: "High Confidence" }), false);
  assert.equal(passesGate({ score: 4.8, legitimacy: "Suspicious" }), false);
  assert.equal(passesGate(reportVerdict("no header")), false);
});

test("pending approvals: each report and hash once, minus those with a submit outcome", () => {
  const h = (c) => c.repeat(64);
  const approvals = [
    { report: 7, hash: h("a") },
    { report: 7, hash: h("a") },
    { report: 8, hash: h("b") },
    { report: 9, hash: "short" },
    { report: "10", hash: h("c") },
    { report: 7, hash: h("d") },
  ];
  const ledger = [{ stage: "submit", report: 8, hash: h("b"), outcome: "submitted" }];
  assert.deepEqual(pendingApprovals(approvals, ledger), [{ report: 7, hash: h("a") }, { report: 7, hash: h("d") }]);
});

test("a submit refused before the click runs again only on a newer approval; a clicked one never does", () => {
  const hash = "a".repeat(64);
  const old = { at: "2026-01-01T10:00:00.000Z", report: 7, hash };
  const fresh = { ...old, at: "2026-01-02T10:00:00.000Z" };
  const line = { at: "2026-01-01T10:05:00.000Z", stage: "submit", report: 7, hash, clicked: false, outcome: "parked: fill-issues-on-submit" };
  assert.deepEqual(pendingApprovals([old], [line]), []);
  assert.deepEqual(pendingApprovals([old, fresh], [line]), [fresh]);
  assert.deepEqual(pendingApprovals([old, fresh], [{ ...line, clicked: true }, line]), []);
  assert.deepEqual(pendingApprovals([old, fresh], [{ ...line, clicked: undefined }]), []);
});

test("runOutcome reads run.mjs's last ok/parked line and its warnings", () => {
  assert.deepEqual(runOutcome("packet: x\nwarn: set-status exited 4\nok: submitted\n", 0), { outcome: "ok", warn: ["set-status exited 4"], clicked: false });
  assert.deepEqual(runOutcome("parked: inspect\nparked: captcha-on-submit\n", 2), { outcome: "parked: captcha-on-submit", warn: [], clicked: false });
  assert.equal(runOutcome("Error: boom\n", 1).outcome, "error: Error: boom");
});

test("runOutcome says whether the submit click was reached, whichever way the run ended", () => {
  const click = "clicking: sole submit control\n";
  assert.equal(runOutcome(`${click}parked: submit-unconfirmed\n`, 2).clicked, true);
  assert.equal(runOutcome("parked: changed-since-approval\n", 2).clicked, false);
  assert.deepEqual(runOutcome(`${click}Error: closeSession boom\n`, 1), { outcome: "error: Error: closeSession boom", warn: [], clicked: true });
  assert.equal(runOutcome("Error: 2 submit controls: A | B\n", 1).clicked, false);
  assert.equal(runOutcome(`${click}ok: submitted\n`, 0).clicked, true);
});

test("the submit cap counts clicks only, and a line without the field fails closed", () => {
  const day = "2026-12-05";
  const s = (outcome, extra = {}) => ({ day, stage: "submit", outcome, ...extra });
  const ledger = [
    s("submitted", { clicked: true }),
    s("parked: submit-unconfirmed", { clicked: true }),
    s("parked: captcha-on-submit", { clicked: true }),
    s("parked: not-the-approved-packet", { clicked: false }),
    s("error: 2 submit controls", { clicked: false }),
    s("submitted"),
    s("submitted", { clicked: true, day: "2026-12-04" }),
  ];
  assert.equal(usedToday(ledger, "submit", day), 4);
});

test("livenessVerdict keeps expired and uncertain apart", () => {
  assert.equal(livenessVerdict("✅ active     https://x\n\nResults: 1 active  0 expired  0 uncertain  (1 via API, no browser)\n", 0), "active");
  assert.equal(livenessVerdict("❌ expired    https://x\n           gone\n\nResults: 0 active  1 expired  0 uncertain  (0 via API, no browser)\n", 1), "expired");
  assert.equal(livenessVerdict("⚠️ uncertain  https://x\n           browser unavailable\n\nResults: 0 active  0 expired  1 uncertain  (0 via API, no browser)\n", 1), "uncertain");
  assert.equal(livenessVerdict("Fatal: boom\n", 1), "uncertain");
});

const LIMIT = "failed: You've hit your 5-hour limit · resets 10:50am (America/Los_Angeles)";
const REFUSED = "failed: connect ECONNREFUSED 127.0.0.1:3000";

test("a run that never reached a worker costs no cap; one that ran does", () => {
  const day = "2026-12-14";
  const ev = (outcome) => ({ day, stage: "evaluate", ...(outcome === undefined ? {} : { outcome }) });
  const ledger = [
    ev(LIMIT),
    ev(REFUSED),
    ev("failed: /api/run answered 500: x"),
    ev("ok"),
    ev("failed: This evaluation didn't produce a report to save, so it isn't in your tracker"),
    ev("failed: /api/run answered 422: truncated"),
    ev(undefined),
  ];
  assert.equal(usedToday(ledger, "evaluate", day), 4);
  assert.equal(retryable({ stage: "gate", outcome: `skip: ${LIMIT}` }), false);
  const tailor = [{ day, stage: "tailor", outcome: LIMIT }, { day, stage: "tailor", outcome: "ok" }];
  assert.equal(usedToday(tailor, "tailor", day), 1);
});

test("only a final ledger line keeps a URL from being picked again", () => {
  const l = (url, stage, outcome) => ({ url, stage, outcome });
  const ledger = [
    l("expired", "liveness", "expired"),
    l("evaluated", "evaluate", "ok"),
    l("gated", "gate", "skip: score 3.1, High Confidence"),
    l("noreport", "evaluate", "failed: This evaluation didn't produce a report"),
    l("legacy", "liveness", "expired or uncertain"),
    l("limit", "evaluate", LIMIT),
    l("refused", "evaluate", REFUSED),
    l("twice", "liveness", "uncertain"),
    l("twice", "liveness", "uncertain"),
    l("thrice", "liveness", "uncertain"),
    l("thrice", "liveness", "uncertain"),
    l("thrice", "liveness", "uncertain"),
  ];
  assert.deepEqual([...excludedUrls(ledger)].sort(), ["evaluated", "expired", "gated", "legacy", "noreport", "thrice"]);
});

test("daily with the dashboard down evaluates nothing, keeps every pick and exits 1", async () => {
  const { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "apply-chain-"));
  try {
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "profile.yml"), "apply:\n  daily:\n    evaluations: 1\n");
    // No portals.yml or pipeline.md: reaching buildModel or liveness would throw.
    assert.equal(await daily({ root, probe: async () => false }), 1);
    assert.equal(existsSync(join(root, "data", "apply-ledger.jsonl")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daily does nothing until apply.daily is in the profile", async () => {
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "apply-chain-"));
  try {
    assert.equal(await daily({ root }), 0);
    assert.equal(existsSync(join(root, "data", "apply-ledger.jsonl")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
