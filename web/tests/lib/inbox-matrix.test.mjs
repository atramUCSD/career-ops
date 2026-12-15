import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WEIGHTS, formulaScore, gradeRow, median, quadrant } from "../../src/lib/inbox-matrix.mjs";

const targets = { roles: ["Product Designer"], places: ["San Diego"], wantsRemote: true, payFloor: 150000, currency: "USD" };

test("gradeRow: each criterion from the fit rules", () => {
  const g = gradeRow({ title: "Senior Product Designer", location: "Remote (US)", pay: "$180,000 - $220,000", age: 3, levelGap: 0 }, targets);
  assert.deepEqual(g, { title: 1, pay: 1, location: 1, fresh: 0.9, level: 1 });
  const weak = gradeRow({ title: "Data Analyst", location: "Austin, TX", pay: "$120k", age: 45, levelGap: 2 }, targets);
  assert.deepEqual(weak, { title: 0, pay: 0, location: 0.25, fresh: 0, level: 0 });
});

test("gradeRow: missing data is null, an ineligible place is 0, foreign pay is not compared", () => {
  assert.deepEqual(gradeRow({ title: "Designer" }, null), { title: null, pay: null, location: null, fresh: null, level: null });
  assert.equal(gradeRow({ location: "Remote", eligibility: "warn" }, targets).location, 0);
  assert.equal(gradeRow({ pay: "€200.000" }, targets).pay, null);
});

test("formulaScore: weighted mean, unknowns neutral, all-zero weights null", () => {
  assert.equal(formulaScore({ title: 1, pay: 0, location: null, fresh: null, level: null }, { title: 1, pay: 1, location: 0, fresh: 0, level: 0 }), 50);
  assert.equal(formulaScore({ title: null, pay: null, location: null, fresh: null, level: null }, DEFAULT_WEIGHTS), 50);
  assert.equal(formulaScore({ title: 1 }, { title: 0 }), null);
});

test("quadrant: midpoints split the matrix", () => {
  assert.deepEqual([quadrant(4, 80), quadrant(4, 20), quadrant(1, 80), quadrant(1, 20)], ["sweet", "terms", "wishlist", "skip"]);
});

test("quadrant: a median split separates a crowded top-right", () => {
  const split = { match: median([3, 4, 5]), formula: median([60, 70, 80, 90]) };
  assert.deepEqual(split, { match: 4, formula: 75 });
  assert.deepEqual([quadrant(5, 90, split), quadrant(3, 60, split)], ["sweet", "skip"]);
  assert.equal(median([]), null);
});
