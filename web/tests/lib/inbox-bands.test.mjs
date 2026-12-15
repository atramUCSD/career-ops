import test from "node:test";
import assert from "node:assert/strict";
import { bandCounts, fitBand } from "../../src/lib/inbox-bands.mjs";

test("fitBand: floors at 4, 3 and 2; no score is unranked", () => {
  assert.deepEqual([5, 4, 3.9, 3, 2, 1.9, 0].map(fitBand), ["premier", "premier", "strong", "strong", "ordinary", "low", "low"]);
  assert.equal(fitBand(null), "unranked");
  assert.equal(fitBand(Number.NaN), "unranked");
});

test("bandCounts: band order, unranked last, empty bands dropped", () => {
  assert.deepEqual(bandCounts([1, null, 4.5, 1.2]), [
    { band: "premier", count: 1 },
    { band: "low", count: 2 },
    { band: "unranked", count: 1 },
  ]);
});
