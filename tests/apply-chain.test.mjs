/**
 * apply-runner/chain.mjs: which postings the unattended run evaluates, the
 * daily caps, the 4.0 gate, and which approvals the drain still owes a submit.
 * Pure functions only; the dashboard routes and run.mjs are not started.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMatrix } from "../lib/posting-matrix.mjs";
import { capsFrom, daily, DEFAULT_CAPS, isEmployerAts, passesGate, pendingApprovals, reportVerdict, runOutcome, selectPostings, usedToday } from "../apply-runner/chain.mjs";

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

test("runOutcome reads run.mjs's last ok/parked line and its warnings", () => {
  assert.deepEqual(runOutcome("packet: x\nwarn: set-status exited 4\nok: submitted\n", 0), { outcome: "ok", warn: ["set-status exited 4"] });
  assert.deepEqual(runOutcome("parked: inspect\nparked: captcha-on-submit\n", 2), { outcome: "parked: captcha-on-submit", warn: [] });
  assert.equal(runOutcome("Error: boom\n", 1).outcome, "error: Error: boom");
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
