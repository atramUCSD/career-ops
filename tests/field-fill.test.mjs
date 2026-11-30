import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pass, fail } from './helpers.mjs';
import { appendFieldFill, countFill, fillDrops, fillRows, loadFieldFill, MIN_JOBS } from '../lib/field-fill.mjs';

console.log('\nField fill-rate drift (lib/field-fill.mjs)');

function check(label, ok, detail) {
  if (ok) pass(label);
  else fail(`${label}: ${detail}`);
}

const job = (over = {}) => ({ title: 'Engineer', url: 'https://x/1', location: 'Remote', description: 'd', postedAt: 1, ...over });
const run = (n, over) => {
  const counts = new Map();
  for (let i = 0; i < n; i++) countFill(counts, 'acme', job(over));
  return counts;
};
const history = (runs) => runs.flatMap((counts, i) => fillRows(counts, `t${i}`));

const healthy = history([run(40), run(40), run(40)]);

const blankLocation = fillDrops(run(40, { location: '  ' }), healthy);
check('a field gone blank on every posting warns', blankLocation.length === 1 && blankLocation[0].field === 'location', JSON.stringify(blankLocation));
check('the warning carries both rates', blankLocation[0]?.now === 0 && blankLocation[0]?.before === 1, JSON.stringify(blankLocation[0]));

check('a steady run does not warn', fillDrops(run(40), healthy).length === 0, 'warned on an unchanged run');

const neverHad = history([run(40, { description: '' }), run(40, { description: '' }), run(40, { description: '' })]);
check('a field the provider never supplies does not warn', fillDrops(run(40, { description: '' }), neverHad).length === 0, 'warned on a low baseline');

check('a run below MIN_JOBS is not judged', fillDrops(run(MIN_JOBS - 1, { location: '' }), healthy).length === 0, 'judged a tiny run');
check('fewer than 3 baseline runs is not judged', fillDrops(run(40, { location: '' }), history([run(40), run(40)])).length === 0, 'judged without a baseline');

const numberZero = new Map();
countFill(numberZero, 'acme', job({ postedAt: 0 }));
countFill(numberZero, 'acme', job({ postedAt: Number.NaN }));
check('0 counts as a date, NaN does not', numberZero.get('acme').filled.postedAt === 1, JSON.stringify(numberZero.get('acme')));

const dir = mkdtempSync(join(tmpdir(), 'field-fill-'));
try {
  const file = join(dir, 'data', 'field-fill.tsv');
  appendFieldFill(fillRows(run(40), 'a'), file);
  appendFieldFill(fillRows(run(40), 'b'), file);
  const text = readFileSync(file, 'utf-8');
  check('the header is written once', text.split('timestamp\tprovider').length === 2, text.slice(0, 120));
  const rows = loadFieldFill(file);
  check('rows round-trip through the ledger', rows.length === 10 && rows[0].jobs === 40 && rows[0].filled === 40, JSON.stringify(rows[0]));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
