import { test } from "node:test";
import assert from "node:assert/strict";
import { alertRunNote, pendingUrls, prunedEntry } from "../../src/lib/alert-run.mjs";

const pipeline = `# Pipeline
## Pending
- [ ] https://x.test/1 | Acme | Designer
- [ ] https://x.test/3 | Beta | Engineer
## Processed
- [ ] https://x.test/9 | Old | Role
- [x] https://x.test/2 | Acme | Writer
`;
const pruned = "at\tkind\turl\tcompany\trole\treason\n"
  + "2026-12-18T03:00:00.000Z\taged\thttps://x.test/2\tAcme\tWriter\taged out (found 2026-12-03, 15 days > 14)\n";
const state = {
  lastRun: "2026-12-19T03:00:00.000Z",
  runs: [
    { id: "2026-12-18T15:00:00.000Z", pending: ["https://x.test/1", "https://x.test/2"] },
    { id: "2026-12-19T03:00:00.000Z", pending: ["https://x.test/1", "https://x.test/3"] },
  ],
};

test("pending URLs stop at the Processed heading, as the mail's model reads them", () => {
  assert.deepEqual(pendingUrls(pipeline), ["https://x.test/1", "https://x.test/3"]);
});

test("an older mail counts what arrived and left since, and says why its posting left", () => {
  const note = alertRunNote({ run: "2026-12-18T15:00:00.000Z", focus: "https://x.test/2", state, pending: pendingUrls(pipeline), prunedTsv: pruned });
  assert.deepEqual(note, {
    builtAt: "2026-12-18T15:00:00.000Z", known: true, stale: true, arrived: 1, left: 1,
    focusLeft: { at: "2026-12-18T03:00:00.000Z", reason: "aged out (found 2026-12-03, 15 days > 14)" },
  });
});

test("the newest mail with an unchanged inbox, or no run at all, says nothing", () => {
  assert.equal(alertRunNote({ run: state.lastRun, state, pending: pendingUrls(pipeline) }), null);
  assert.equal(alertRunNote({ run: "", state, pending: [] }), null);
  assert.equal(alertRunNote({ run: "not a date", state, pending: [] }), null);
});

test("a run with no snapshot is flagged only when a newer alert exists", () => {
  assert.equal(alertRunNote({ run: "2026-12-20T03:00:00.000Z", state, pending: [] }), null);
  const old = alertRunNote({ run: "2026-12-01T03:00:00.000Z", state, pending: [] });
  assert.equal(old?.known, false);
  assert.equal(old?.stale, true);
});

test("a posting the prune never moved has no pruned entry", () => {
  assert.equal(prunedEntry(pruned, "https://x.test/1"), null);
});
