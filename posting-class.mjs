#!/usr/bin/env node
/**
 * posting-class.mjs — classify and prioritise postings. Read-only.
 *
 *   node posting-class.mjs <postings.json> [--summary]
 *
 * The input is a JSON array of postings: { company, global, via?, repostCount?,
 * ageDays?, liveness?, legitimacy?, reqId?, evergreenDeclared?, hardStop? }.
 * Output is the ranked list with cell probabilities, priority and the
 * recommendation; --summary prints a table instead.
 */
import { readFileSync } from 'node:fs';
import { isMainModule } from './lib/is-main-module.mjs';
import { loadMatrix } from './lib/posting-matrix.mjs';
import { explainPosting, rankPostings } from './lib/posting-priority.mjs';

export function run(postings, matrix = loadMatrix()) {
  return rankPostings(postings.map((p) => explainPosting(p, matrix)), matrix.per_company_cap);
}

function summary(rows) {
  const pct = (p) => `${Math.round(p * 100)}%`;
  const lines = ['priority  global  company                     leading cell                      action'];
  for (const r of rows) {
    const lead = r.topCells[0];
    lines.push([
      (r.priority ?? NaN).toFixed(3).padStart(8),
      String(r.global ?? '-').padStart(6),
      String(r.company ?? '').slice(0, 26).padEnd(26),
      `${lead.cell} ${pct(lead.p)}`.padEnd(32),
      `${r.recommendation ?? '-'}${r.capped ? ' (over company cap)' : ''}`,
    ].join('  '));
  }
  return lines.join('\n');
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (args.includes('--help') || args.includes('-h')) {
    console.log('usage: node posting-class.mjs <postings.json> [--summary]');
  } else if (!file) {
    console.error('usage: node posting-class.mjs <postings.json> [--summary]');
    process.exitCode = 2;
  } else {
    const rows = run(JSON.parse(readFileSync(file, 'utf8')));
    console.log(args.includes('--summary') ? summary(rows) : JSON.stringify(rows, null, 2));
  }
}
