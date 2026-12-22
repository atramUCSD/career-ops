// yoeBranches / yoeFloor: years of experience read from a description.
import { pass, fail } from './helpers.mjs';
import { yoeBranches, yoeFloor } from '../enrich-jd.mjs';

const cases = [
  ['No prior experience required. Must be at least 18 years of age.', null],
  ['Applicants must be 21 years old. 3+ years of embedded C experience.', 3],
  ['Founded 25 years ago, we build radios. 5 years of firmware experience required.', 5],
  ['BS + 12 years OR MS + 10 years OR PhD + 8 years of experience.', 10],
  ['5-7 years of professional experience.', 5],
];
for (const [text, want] of cases) {
  const got = yoeFloor(yoeBranches(text));
  if (got === want) pass(`yoe floor ${want} for "${text}"`);
  else fail(`yoeFloor("${text}") = ${got}, expected ${want}`);
}
