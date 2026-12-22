// clearanceIn: the clearance tier read from a posting's description.
import { pass, fail } from './helpers.mjs';
import { clearanceIn } from '../enrich-jd.mjs';

const cases = [
  // Ordinary text that names no clearance.
  ['BS in Comp Sci or a related field is preferred.', 'none'],
  ['Experience with poly etch and gate modules.', 'none'],
  ['Cal Poly graduates welcome.', 'none'],
  ['Degree in Computer Science.', 'none'],
  ['This employer participates in the Employee Polygraph Protection Act notice.', 'none'],
  ['As a Lead Full Stack Engineer, you are a poly skilled technologist.', 'none'],
  ['Founded in a Brooklyn sci-fi bookstore.', 'none'],
  ['Experience with PyTorch, or sci-kit is required.', 'none'],
  // Held on day one.
  ['Active TS//SCI + Poly', 'ts_sci'],
  ['TS//SCI w Poly - Maryland', 'ts_sci'],
  ['Active TS//SCI with ability to obtain CI poly', 'ts_sci'],
  ['Secret level clearance with ability to obtain and maintain a TS//SCI + Poly', 'ts_sci_obtainable'],
  ['Active TS/SCI required.', 'ts_sci'],
  ['Must hold a TS/SCI with Full Scope Poly.', 'ts_sci'],
  ['Requires an active TS SCI clearance.', 'ts_sci'],
  ['Requires a TS-SCI clearance with CI Poly.', 'ts_sci'],
  ['Top Secret/SCI clearance required.', 'ts_sci'],
  ['Candidates must have SCI eligibility.', 'ts_sci'],
  ['Must hold a CI poly.', 'ts_sci'],
  ['Current clearance with poly required.', 'ts_sci'],
  // Sponsored.
  ['Ability to obtain TS/SCI.', 'ts_sci_obtainable'],
  ['Must be able to obtain and maintain an active Top Secret clearance.', 'ts_sci_obtainable'],
  ['Must be able to obtain and maintain a Top Secret clearance.', 'ts_sci_obtainable'],
  ['Must be able to obtain a Secret clearance, with an active TS/SCI required.', 'ts_sci'],
  // Eligibility asked, not a clearance held: passes like a sponsored one.
  ['Must be eligible for a TS/SCI clearance.', 'ts_sci_obtainable'],
  ['Candidates must be TS/SCI eligible.', 'ts_sci_obtainable'],
  ['US citizenship and eligibility for TS/SCI access required.', 'ts_sci_obtainable'],
  ['Must hold an active Secret clearance and be eligible for TS/SCI.', 'ts_sci_obtainable'],
  // ...unless it must be active or current, or the phrase is about something else.
  ['Must have current TS/SCI eligibility.', 'ts_sci'],
  ['Must be eligible for an active TS/SCI.', 'ts_sci'],
  ['US citizens eligible for remote work, TS/SCI required.', 'ts_sci'],
  // Secret tier.
  ['UI/UX Developer / Active Secret', 'secret'],
  ['An active Secret security clearance is required.', 'secret'],
];

for (const [text, want] of cases) {
  const got = clearanceIn(text);
  if (got === want) pass(`clearanceIn: ${want} for "${text}"`);
  else fail(`clearanceIn("${text}") = ${got}, expected ${want}`);
}
