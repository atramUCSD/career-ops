// /review's view of an apply-runner packet, and the approval line the approve
// route appends (fork-only one-tap submit). The hash check is what keeps a tap
// on a stale page from submitting a packet that was re-prepared since.
//
// Run (from web/): node --test tests/lib/apply-review-packet.test.mjs

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { appendApproval, currentApprovalHash, failedSubmits, readReviewPacket } from "../../src/lib/apply/review-packet.mjs";

const root = mkdtempSync(join(tmpdir(), "review-packet-"));
after(() => rmSync(root, { recursive: true, force: true }));
const HASH = "a".repeat(64);

function packetDir(name, packet, approval) {
  const dir = join(root, "output", name, "apply");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "packet.json"), JSON.stringify(packet));
  if (approval !== undefined) writeFileSync(join(dir, "approval.txt"), `${approval}\n`);
  return dir;
}

test("a ready packet with a matching approval.txt can be approved", () => {
  const dir = packetDir("007-acme-eng", { status: "ready", hash: HASH, url: "https://boards.greenhouse.io/acme/jobs/1", answers: [{ id: "co0", label: "Why us?", value: "x", source: "drafted", required: true }] }, HASH);
  writeFileSync(join(dir, "filled.png"), "png");
  const p = readReviewPacket(dir, join(root, "output"));
  assert.equal(p.status, "ready");
  assert.equal(p.shot, `/api/output?file=${encodeURIComponent("output/007-acme-eng/apply/filled.png")}`);
  assert.deepEqual(p.answers, [{ id: "co0", label: "Why us?", required: true, value: "x", source: "drafted", check: false }]);
  assert.equal(currentApprovalHash(dir), HASH);
});

test("an approval.txt that disagrees with the packet blocks approval", () => {
  const dir = packetDir("008-acme-eng", { status: "ready", hash: HASH }, "b".repeat(64));
  assert.equal(currentApprovalHash(dir), null);
});

test("a parked packet reads as apply-by-hand, with no hash and only web links", () => {
  const dir = packetDir("009-acme-eng", { status: "parked", parked: "captcha", hash: HASH, url: "javascript:alert(1)" }, HASH);
  const p = readReviewPacket(dir, join(root, "output"));
  assert.equal(p.status, "parked");
  assert.equal(p.parked, "captcha");
  assert.equal(p.hash, null);
  assert.equal(p.url, "");
  assert.equal(currentApprovalHash(dir), null);
});

test("no packet.json means no packet", () => {
  assert.equal(readReviewPacket(join(root, "nowhere"), root), null);
});

test("appendApproval appends one line per call and refuses a malformed approval", () => {
  appendApproval(root, { report: 7, hash: HASH, at: "t1" });
  appendApproval(root, { report: 7, hash: HASH, at: "t2" });
  const lines = readFileSync(join(root, "data", "apply-approvals.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines, [{ at: "t1", report: 7, hash: HASH }, { at: "t2", report: 7, hash: HASH }]);
  assert.throws(() => appendApproval(root, { report: "7", hash: HASH }), /report number/);
  assert.throws(() => appendApproval(root, { report: 7, hash: "abc" }), /64-hex/);
});

test("a packet with a submit marker reads as clicked", () => {
  for (const marker of ["submit-started.json", "submit.json"]) {
    const dir = packetDir(`010-${marker}`, { status: "ready", hash: HASH }, HASH);
    assert.equal(readReviewPacket(dir, join(root, "output")).clickStarted, false);
    writeFileSync(join(dir, marker), "{}");
    assert.equal(readReviewPacket(dir, join(root, "output")).clickStarted, true);
  }
});

test("failedSubmits lists only reports refused before any click and not approved since", () => {
  const data = join(root, "failed");
  mkdirSync(join(data, "data"), { recursive: true });
  assert.equal(failedSubmits(data).size, 0);
  const submit = (report, clicked, at = "2026-01-01T10:05:00.000Z") => ({ at, stage: "submit", report, hash: HASH, clicked, outcome: "parked: fill-issues-on-submit" });
  const lines = [
    submit(1, false),
    submit(2, false),
    submit(3, true), submit(3, false, "2026-01-02T10:05:00.000Z"),
    submit(4, undefined),
    { at: "2026-01-01T10:05:00.000Z", stage: "prep", report: 5, outcome: "parked: captcha" },
  ];
  writeFileSync(join(data, "data", "apply-ledger.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"torn`);
  appendApproval(data, { report: 1, hash: HASH, at: "2026-01-01T10:00:00.000Z" });
  appendApproval(data, { report: 2, hash: HASH, at: "2026-01-01T11:00:00.000Z" });
  assert.deepEqual([...failedSubmits(data)], [[1, "parked: fill-issues-on-submit"]]);
});
