import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadMatrix, validateMatrix } from '../lib/posting-matrix.mjs';
import { classify, featuresFor } from '../lib/posting-class.mjs';
import { calibrate, explainPosting, rankPostings, templateRate } from '../lib/posting-priority.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'posting-matrix-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
const missing = join(tmp, 'none.yml');
const matrix = loadMatrix({ profilePath: missing, learnedPath: missing });
const lead = (p) => explainPosting(p, matrix).topCells[0].cell;

test('the shipped template validates', () => {
  assert.equal(matrix.version, 1);
});

test('no signals returns the prior', () => {
  const c = classify([], matrix);
  for (const [axis, priors] of Object.entries(matrix.axes)) {
    for (const [v, p] of Object.entries(priors)) assert.ok(Math.abs(c.marginals[axis][v] - p) < 1e-9);
  }
  assert.ok(Math.abs(c.cells.reduce((s, x) => s + x.p, 0) - 1) < 1e-9);
});

test('golden postings land in their cell', () => {
  assert.equal(lead({ company: 'Google', reqId: 'R1', liveness: 'active' }), 'halo/direct/active');
  assert.equal(lead({ company: 'Fictional Corp', via: 'Hays' }), 'established/agency/active');
  assert.equal(lead({ company: 'Fictional Corp', repostCount: 5, ageDays: 120, evergreenDeclared: true }), 'established/direct/evergreen');
  assert.equal(lead({ company: 'Fictional Corp', liveness: 'expired', legitimacy: 'Suspicious', repostCount: 3 }), 'established/direct/ghost');
});

test('correlated tier signals are capped, not summed', () => {
  const m = structuredClone(matrix);
  m.employers.big_tech_peer.push('Google');
  m.employers.top_tech_2026.push('Google');
  const signals = featuresFor({ company: 'Google' }, m);
  assert.equal(signals.length, 3);
  // big_tech alone already hits the group cap, so the two extra lists add nothing.
  const once = classify(['tag:big_tech'], m).marginals.employer.halo;
  const thrice = classify(signals, m).marginals.employer.halo;
  assert.ok(Math.abs(thrice - once) < 1e-12);
});

test('Global passes through and priority rises with fit', () => {
  const lo = explainPosting({ company: 'Fictional Corp', global: 3.2 }, matrix);
  const hi = explainPosting({ company: 'Fictional Corp', global: 4.6 }, matrix);
  assert.equal(lo.global, 3.2);
  assert.ok(hi.priority > lo.priority);
});

test('the ghost gate says Research first, never Skip', () => {
  const g = explainPosting({ company: 'Fictional Corp', global: 4.5, ageDays: 90, evergreenDeclared: true }, matrix);
  assert.equal(g.suspicious, true);
  assert.equal(g.recommendation, 'Research first');
  const ghost = explainPosting({ company: 'Fictional Corp', global: 4.5, liveness: 'expired', legitimacy: 'Suspicious' }, matrix);
  assert.equal(ghost.recommendation, 'Research first');
  assert.equal(explainPosting({ company: 'Fictional Corp', global: 4.5 }, matrix).recommendation, 'Apply');
});

test('rankPostings keeps at most cap per company at the top', () => {
  const rows = [5, 4.9, 4.8, 3].map((g, i) => ({ company: i < 3 ? 'A' : 'B', global: g, priority: g }));
  const ranked = rankPostings(rows, 2);
  assert.deepEqual(ranked.map((r) => [r.company, r.global]), [['A', 5], ['A', 4.9], ['B', 3], ['A', 4.8]]);
  assert.equal(ranked[3].capped, true);
});

test('calibration: soft counts, shrinkage, censored silence', () => {
  const cells = classify(['tag:big_tech'], matrix).cells;
  const one = calibrate([{ cells, outcome: 'callback' }], matrix).cells;
  const n = Object.values(one).reduce((s, c) => s + c.n, 0);
  assert.ok(Math.abs(n - 1) < 1e-9, 'one row spreads exactly one count');
  const top = cells[0];
  const m = templateRate(top.values, matrix);
  assert.ok(one[top.cell].rate > m && one[top.cell].rate < m + 0.1, 'a 1-for-1 cell stays near its default');
  const fresh = calibrate([{ cells, outcome: 'silent', ageDays: 0 }], matrix).cells[top.cell];
  const old = calibrate([{ cells, outcome: 'silent', ageDays: 60 }], matrix).cells[top.cell];
  assert.equal(fresh.beta, 0);
  assert.ok(old.beta > 0 && old.rate < m);
});

test('learned rates and profile employers load; a broken file throws', () => {
  const profile = join(tmp, 'profile.yml');
  const learned = join(tmp, 'learned.yml');
  writeFileSync(profile, 'scoring:\n  posting_matrix:\n    employers:\n      unicorn: [Fictional Unicorn]\n');
  writeFileSync(learned, 'cells:\n  established/direct/active: { alpha: 5, beta: 5, n: 10, rate: 0.4 }\n');
  const m = loadMatrix({ profilePath: profile, learnedPath: learned });
  assert.ok(m.employers.big_tech.includes('Google'), 'defaults kept');
  assert.ok(m.employers.unicorn.includes('Fictional Unicorn'));
  assert.equal(m.learned['established/direct/active'].rate, 0.4);
  writeFileSync(learned, 'cells: [unclosed');
  assert.throws(() => loadMatrix({ profilePath: profile, learnedPath: learned }), /cannot parse/);
});

test('validation rejects priors that do not sum to 1', () => {
  const m = structuredClone(matrix);
  m.axes.intent.active = 0.9;
  assert.throws(() => validateMatrix(m), /sum to/);
});
