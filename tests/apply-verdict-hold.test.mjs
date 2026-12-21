/**
 * apply-runner/verdict-hold.mjs: a high score is not permission to submit. The
 * last test runs `run.mjs prep` for real on a held report, up to the packet
 * /review reads; a hold is decided before any browser opens.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { passesGate, reportVerdict } from "../apply-runner/chain.mjs";
import { verdictHold } from "../apply-runner/verdict-hold.mjs";

const URL_ = "https://job-boards.greenhouse.io/acme/jobs/123";
const report = (summary) => `# Evaluation: Acme — Engineer

**Date:** 2026-12-21
**URL:** ${URL_}
**Score:** 4.6/5
**Legitimacy:** High Confidence

## Machine Summary

\`\`\`yaml
company: "Acme"
role: "Engineer"
score: 4.6
${summary}
\`\`\`
`;
const APPLY = 'final_decision: "Apply"\nhard_stops: []';

test("a report that says Apply, with no hard stops and no old repost, is not held", () => {
  assert.equal(verdictHold(report(APPLY), { url: URL_ }), null);
});

test("every other final decision is held, whatever the score", () => {
  for (const d of ["Skip", "Consider", "Research first"]) {
    const md = report(`final_decision: "${d}"\nhard_stops: []`);
    assert.equal(passesGate(reportVerdict(md)), true, "the score alone would have passed it");
    assert.equal(verdictHold(md), `held-by-verdict: the evaluation says ${d}`);
  }
});

test("a hard stop holds the row even beside an Apply, and is named", () => {
  assert.equal(verdictHold(report('final_decision: "Apply"\nhard_stops:\n  - "Onsite in Austin"')), "held-by-verdict: hard stop: Onsite in Austin");
});

test("a report that cannot be read is held, not passed", () => {
  assert.match(verdictHold(""), /no final decision/);
  assert.match(verdictHold("# X\n\n**Score:** 4.8/5\n"), /no final decision/);
  assert.match(verdictHold(report('final_decision: "Apply"')), /does not list its hard stops/);
});

test("an old repost is held; a fresh one and another posting's cluster are not", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const cluster = (firstSeen, url = URL_) => [{ firstSeen, repostCount: 3, appearances: [{ url: "https://job-boards.greenhouse.io/acme/jobs/99" }, { url }] }];
  assert.equal(verdictHold(report(APPLY), { url: URL_, now, clusters: cluster("2026-10-20") }), "held-by-verdict: reposted 3 times since 2026-10-20");
  assert.equal(verdictHold(report(APPLY), { url: URL_, now, clusters: cluster("2026-12-01") }), null);
  assert.equal(verdictHold(report(APPLY), { url: URL_, now, clusters: cluster("2026-10-20", "https://job-boards.greenhouse.io/acme/jobs/7") }), null);
});

const CODE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The packet reader lives under web/, which a core-only checkout does not have.
const NO_WEB = !existsSync(join(CODE, "web", "src")) && "web/ not present in this checkout";

test("run.mjs prep parks a held row for /review with the reason and no approval hash", { skip: NO_WEB }, async () => {
  const code = CODE;
  const { readReviewPacket } = await import(pathToFileURL(join(CODE, "web", "src", "lib", "apply", "review-packet.mjs")).href);
  const root = mkdtempSync(join(tmpdir(), "verdict-hold-"));
  try {
    for (const d of ["data", "reports", "config"]) mkdirSync(join(root, d));
    writeFileSync(join(root, "config", "profile.yml"), "candidate:\n  full_name: Test Person\n");
    writeFileSync(join(root, "portals.yml"), "tracked_companies: []\n");
    writeFileSync(join(root, "reports", "007-acme-2026-12-21.md"), report('final_decision: "Skip"\nhard_stops: []'));
    writeFileSync(
      join(root, "data", "applications.md"),
      "# Applications Tracker\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|------|---------|------|-------|--------|-----|--------|-------|\n| 7 | 2026-12-21 | Acme | Engineer | 4.6/5 | Evaluated | ❌ | [007](../reports/007-acme-2026-12-21.md) | prepared: awaiting review |\n",
    );
    const r = spawnSync(process.execPath, ["apply-runner/run.mjs", "prep", "--report", "7"], { cwd: code, encoding: "utf8", env: { ...process.env, CAREER_OPS_ROOT: root } });
    assert.match(r.stdout, /^parked: held-by-verdict: the evaluation says Skip$/m, r.stderr);
    assert.equal(r.status, 2);
    const out = join(root, "output");
    const packet = readReviewPacket(join(out, readdirSync(out)[0], "apply"), out);
    assert.equal(packet.status, "parked");
    assert.equal(packet.parked, "held-by-verdict: the evaluation says Skip");
    assert.equal(packet.hash, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
