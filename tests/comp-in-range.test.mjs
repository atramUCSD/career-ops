import { pass, fail } from './helpers.mjs';
import { compIn } from '../enrich-jd.mjs';

const cases = [
  ['The base salary range is $150,000-175,000 per year.', 150000, 175000],
  ['Pay: $140,000 – 180,000', 140000, 180000],
  ['$110,000-$137,000', 110000, 137000],
  ['$120k to 150k plus equity', 120000, 150000],
  ['Salary $165,000', 165000, 165000],
  ['$45 - 60 per hour', null, null],
  ['A competitive salary.', null, null],
];
for (const [text, low, high] of cases) {
  const got = compIn(text);
  if (got.low === low && got.high === high) pass(`compIn reads "${text}"`);
  else fail(`compIn("${text}") = ${got.low}-${got.high}, expected ${low}-${high}`);
}
