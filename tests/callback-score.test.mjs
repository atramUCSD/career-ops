// Guards the match-score rewrite: every hard gate fires on its own, a zero
// always carries a reason, and hat count is what moves a live score.
import assert from 'node:assert/strict';
import { buildScorer, inRegion, regionOf, segmentFor, segmentsOf } from '../callback-score.mjs';
import { FACT_COLUMNS, clearanceIn } from '../enrich-jd.mjs';

const profile = {
  target_roles: {
    primary: ['Front End Engineer', 'Forward Deployed Engineer'],
    archetypes: [{ name: 'Front End / Web Engineer', level: 'Mid-Senior', fit: 'primary' }],
  },
  compensation: { minimum: '$130K' },
  scoring: {
    hats: true, clearance: 'secret', degree: 'bachelor', yoe_ceiling: 8,
    frameworks: ['foundry', 'salesforce'], onsite_within: 'california', sector: 'gov',
  },
};

const URL = 'https://example.com/jobs/1';
const row = { u: URL, c: 'Example', t: 'Front End Engineer', lane: 'frontend', age: 3, seg: 'San Diego' };

// jd-facts.tsv is positional; build fact rows through the real column order so
// a column added to the writer breaks this test instead of the dashboard.
function facts(overrides) {
  const base = {
    url: URL, ok: '1', yoe: '', degree: 'none', clearance: 'none', sector: 'none',
    comp_low: '', comp_high: '', remote: '', hats: '', frameworks: '', fetched: '2026-08-23',
  };
  return new Map([[URL, { ...base, ...overrides }]]);
}

const score = f => buildScorer({ profile, lanes: [], rows: [row], history: [], facts: f })(row);

// Every gate, one at a time.
const gates = [
  ['TS/SCI', { clearance: 'ts_sci' }],
  ['years', { yoe: '12' }],
  ['doctorate', { degree: 'phd' }],
  ['comp ceiling', { comp_high: '110000' }],
];
for (const [name, override] of gates) {
  const s = score(facts(override));
  assert.equal(s.score, 0, `${name} gate should score 0, got ${s.score}`);
  assert.equal(s.band, 'blocked', `${name} gate should band blocked`);
  assert.ok(s.gate && s.gate.length > 5, `${name} gate must name a reason`);
}

// Onsite geography. Relocation is fine anywhere in California, so only an
// onsite req that resolves to another state gates — and an unresolvable
// location never does.
const at = (l, remote) => buildScorer({ profile, lanes: [], rows: [row], history: [], facts: facts({ remote }) })({ ...row, l });
assert.equal(at('Austin, TX', 'onsite').score, 0, 'onsite out of state should gate');
assert.match(at('Austin, TX', 'onsite').gate, /outside California/);
assert.ok(at('San Jose, CA', 'onsite').score > 0, 'onsite in California is fine');
assert.ok(at('Somewhere', 'onsite').score > 0, 'an unresolvable location never gates');
assert.ok(at('Austin, TX', 'hybrid').score > 0, 'only onsite gates');
assert.ok(at('Austin, TX', '').score > 0, 'an unread remote fact never gates');
assert.equal(inRegion('Remote - US', regionOf('california')), null);

// A zero never arrives without a reason, whatever the input.
for (const f of [facts({}), facts({ hats: '' }), facts({ ok: '0' }), new Map()]) {
  const s = score(f);
  if (s.score === 0) assert.ok(s.gate, 'score 0 must carry a gate reason');
}

// The gates that are only penalties must not zero the row.
for (const override of [{ clearance: 'secret' }, { degree: 'masters' }, { yoe: '5' }]) {
  const s = score(facts(override));
  assert.ok(s.score > 0, `${JSON.stringify(override)} is a modifier, not a gate`);
  assert.ok(!s.gate);
}

// Hats are the spine: more hats, higher score, monotonically.
const byHats = ['', 'developer', 'developer,designer', 'developer,designer,ai_advocate']
  .map(hats => score(facts({ hats })).score);
for (let i = 1; i < byHats.length; i++) {
  assert.ok(byHats[i] > byHats[i - 1], `hat count ${i} should outscore ${i - 1}: ${byHats}`);
}

// A read description beats a guess: title-only scoring is capped below a
// confirmed two-hat match so an unread posting can never top the dashboard.
const titleOnly = score(new Map()).score;
assert.ok(titleOnly < byHats[2], `title-only ${titleOnly} must stay under two-hat ${byHats[2]}`);

// The Secret bonus is worth more than nothing but never rescues a gated row.
assert.ok(
  score(facts({ hats: 'developer', clearance: 'secret' })).score
  > score(facts({ hats: 'developer' })).score,
  'a Secret requirement should raise the score',
);
assert.equal(score(facts({ hats: 'developer,designer,ai_advocate', clearance: 'ts_sci' })).score, 0);

// Government customer: a bonus that stacks with the clearance (who buys the work
// vs how thin the pool is) and never rescues a gate.
assert.ok(score(facts({ hats: 'developer', sector: 'gov' })).score > score(facts({ hats: 'developer' })).score);
assert.ok(
  score(facts({ hats: 'developer', sector: 'gov', clearance: 'secret' })).score
  > score(facts({ hats: 'developer', sector: 'gov' })).score,
  'the sector and clearance bonuses stack',
);
assert.equal(score(facts({ hats: 'developer', sector: 'gov', clearance: 'ts_sci' })).score, 0);

// Frameworks count only when the profile lists them.
assert.ok(score(facts({ hats: 'developer', frameworks: 'foundry' })).score > score(facts({ hats: 'developer' })).score);
assert.equal(score(facts({ hats: 'developer', frameworks: 'servicenow' })).score, score(facts({ hats: 'developer' })).score);

// With no description, the title is the only evidence — so a clearance stated
// in the title counts, upward and downward alike.
const byTitle = t => buildScorer({ profile, lanes: [], rows: [row], history: [], facts: new Map() })({ ...row, t });
assert.ok(
  byTitle('UI/UX Developer / Active Secret').score > byTitle('UI/UX Developer').score,
  'a Secret named in the title should raise an unread row',
);
assert.ok(byTitle('Front End Developer, Public Sector').score > byTitle('Front End Developer').score,
  'a public-sector title should raise an unread row');
assert.equal(byTitle('Front End Engineer, TS/SCI with Polygraph').score, 0);
assert.match(byTitle('Front End Engineer, TS/SCI with Polygraph').gate, /TS\/SCI/);

// A profile without scoring.hats is not floored by the hats it never asked for:
// a read, hat-less description scores on the title family. Unread scores the
// same family, capped at 62 (2026-12-21; it was one point under strong).
const noHats = { ...profile, scoring: undefined };
const plain = f => buildScorer({ profile: noHats, lanes: [], rows: [row], history: [], facts: f })(row);
assert.equal(plain(new Map()).score, Math.min(62, plain(facts({ hats: '' })).score));
assert.ok(plain(facts({ hats: '' })).signals.some(s => s.id === 'family'));
assert.ok(!plain(facts({ hats: '' })).signals.some(s => s.id === 'hats'));
assert.equal(plain(facts({ clearance: 'ts_sci' })).score, 0, 'gates still read the description');

// A profile elsewhere, holding more: Seattle-based, TS/SCI, a master's. The
// California corridor, the 8-year ceiling and the TS/SCI stop are not its rules.
const seattle = {
  ...profile,
  scoring: {
    hats: true, clearance: 'ts_sci', degree: 'master', yoe_ceiling: 15,
    onsite_within: { name: 'Washington', places: 'seattle|bellevue|redmond', states: ['wa'] },
    segments: [{ name: 'Seattle', match: 'seattle|bellevue|redmond', pool: 1 }, { name: 'Elsewhere', pool: 0.8 }],
  },
};
const wa = (f, l = 'Seattle, WA') => buildScorer({ profile: seattle, lanes: [], rows: [row], history: [], facts: f })({ ...row, l, seg: 'Seattle' });
assert.ok(wa(facts({ hats: 'developer', remote: 'onsite' })).score > 0, 'onsite in its own region is fine');
assert.ok(wa(facts({ hats: 'developer', remote: 'onsite' }), 'Tacoma, WA').score > 0, 'a home-state abbreviation resolves home');
assert.match(wa(facts({ hats: 'developer', remote: 'onsite' }), 'San Jose, CA').gate, /outside Washington/);
assert.ok(wa(facts({ hats: 'developer', clearance: 'ts_sci' })).score > 0, 'a held TS/SCI is not a stop');
assert.ok(wa(facts({ hats: 'developer', clearance: 'ts_sci' })).signals.some(s => s.id === 'clearance'));
assert.ok(wa(facts({ hats: 'developer', yoe: '12' })).score > 0, 'its own ceiling, not 8');
assert.ok(!wa(facts({ hats: 'developer', degree: 'master' })).signals.some(s => s.id === 'degree'), 'a held master is no penalty');
assert.equal(buildScorer({ profile: seattle, lanes: [], rows: [row], history: [], facts: new Map() })({ ...row, seg: 'Elsewhere' })
  .signals.find(s => s.id === 'pool')?.mult, 0.8, 'the catch-all segment carries its own pool');

// A profile that states nothing gets no candidate rules: only the TS/SCI stop.
const bare = { target_roles: profile.target_roles };
const nb = (f, l = 'Austin, TX') => buildScorer({ profile: bare, lanes: [], rows: [row], history: [], facts: f })({ ...row, l, seg: 'Other / unknown' });
for (const o of [{ yoe: '20' }, { degree: 'phd' }, { remote: 'onsite' }]) assert.ok(nb(facts(o)).score > 0, JSON.stringify(o));
assert.equal(nb(facts({ clearance: 'ts_sci' })).score, 0);
assert.ok(!nb(facts({ clearance: 'secret', sector: 'gov', frameworks: 'foundry', degree: 'master' })).signals
  .some(s => ['clearance', 'sector', 'framework', 'degree', 'pool'].includes(s.id)), 'no bonuses or penalties it never asked for');

// 2026-11-30 filter rules.
// No description read: capped at 62, which a primary title can reach (2026-12-21).
{
  const s = score(new Map());
  assert.ok(s.score > 41 && s.score <= 62, `unread row scored ${s.score} ${s.band}`);
}
// Reposts bite from the third URL, harder from the fifth; two URLs is a normal re-list.
{
  const hist = n => Array.from({ length: n }, (_, i) => ({ url: `${URL}?v=${i}`, company: row.c, title: row.t }));
  const at = n => buildScorer({ profile, lanes: [], rows: [row], history: hist(n), facts: facts({ hats: 'designer,developer', comp_high: '160000' }) })(row);
  const [one, two, three, five] = [1, 2, 3, 5].map(at);
  assert.equal(two.score, one.score, 'two URLs should not be a repost');
  assert.ok(three.score < two.score && five.score < three.score, `repost ladder ${one.score}/${three.score}/${five.score}`);
  assert.ok(three.signals.some(x => x.id === 'repost'));
}
// No pay listed: flagged, score unchanged.
{
  const paid = score(facts({ hats: 'designer,developer', comp_low: '140000', comp_high: '170000' }));
  const unpaid = score(facts({ hats: 'designer,developer' }));
  assert.equal(unpaid.score, paid.score);
  assert.ok(unpaid.signals.some(x => x.id === 'nopay') && !paid.signals.some(x => x.id === 'nopay'));
}

// enrich-jd writes what callback-score reads.
assert.ok(FACT_COLUMNS.includes('hats') && FACT_COLUMNS.includes('yoe') && FACT_COLUMNS.includes('sector'));


// Relocations gate unless the description says remote or low travel; an
// unread relocation gates too, and lifts once enrich-jd reads it.
{
  const reloc = { ...profile, scoring: { ...profile.scoring, segments: [
    { name: 'San Diego', match: 'san diego', pool: 0.96 }, { name: 'Other / relocation', pool: 0.6, gate: true }] } };
  const at = (f, l = 'Austin, TX') => buildScorer({ profile: reloc, lanes: [], rows: [row], history: [], facts: f })({ ...row, l, seg: 'Other / relocation' });
  assert.match(at(new Map()).gate, /no description read/);
  assert.match(at(facts({ hats: 'developer', remote: 'onsite' })).gate, /neither remote nor travel/);
  assert.match(at(facts({ hats: 'developer', travel: '50' })).gate, /neither remote nor travel/);
  assert.ok(at(facts({ hats: 'developer', remote: 'remote' })).score > 0, 'remote in the description lifts it');
  assert.ok(at(facts({ hats: 'developer', travel: '25' })).score > 0, 'travel at 25% lifts it');
  assert.ok(at(facts({ hats: 'developer', travel: '0' })).score > 0, 'no travel lifts it');
  assert.equal(at(new Map(), 'San Diego, CA').gate, 'relocation to San Diego, CA, and no description read to show remote or low travel',
    'the gate follows the segment the row carries, not the location string');
  const home = buildScorer({ profile: reloc, lanes: [], rows: [row], history: [], facts: new Map() })(row);
  assert.equal(home.gate, null, 'a preferred segment never gates');
}

// Required gates, ability to obtain costs 10%, not required is no signal at all.
{
  const jd = s => score(facts({ hats: 'designer,developer', comp_high: '160000', clearance: clearanceIn(s) }));
  const open = jd('No clearance required.');
  const sponsored = jd('Ability to obtain TS/SCI.');
  assert.equal(jd('Active TS/SCI required.').score, 0);
  assert.equal(sponsored.gate, null, 'a sponsorable TS/SCI never gates');
  assert.equal(sponsored.signals.find(s => s.id === 'clearance').mult, 0.9);
  assert.ok(sponsored.score > 0 && sponsored.score < open.score, `sponsored ${sponsored.score}, open ${open.score}`);
  assert.ok(!open.signals.some(s => s.id === 'clearance'));
  const cleared = { ...profile, scoring: { ...profile.scoring, clearance: 'ts_sci' } };
  const held = buildScorer({ profile: cleared, lanes: [], rows: [row], history: [], facts: facts({ hats: 'designer,developer', clearance: 'ts_sci_obtainable' }) })(row);
  assert.equal(held.signals.find(s => s.id === 'clearance').mult, 1.12, 'a TS/SCI holder keeps the bonus');
}

// The norcal preset leaves out the rest of California, which CA_PLACES covers.
{
  const segments = segmentsOf({ scoring: { segments: [
    { name: 'Remote', match: 'remote', pool: 0.9 },
    { name: 'NorCal', preset: 'norcal', pool: 1 },
    { name: 'Texas', match: 'austin', pool: 0.95, gate: true },
    { name: 'Elsewhere', pool: 0.6, gate: true }] } });
  for (const l of ['Palo Alto, CA', 'San Francisco Bay Area', 'SF', 'Santa Rosa, CA', 'Napa, CA', 'Sacramento, CA', 'South Bay, CA']) {
    assert.equal(segmentFor(l, segments), 'NorCal', l);
  }
  for (const l of ['San Diego, CA', 'Los Angeles, CA', 'Irvine, CA', 'Santa Monica, CA', 'Santa Barbara, CA', '']) {
    assert.equal(segmentFor(l, segments), 'Elsewhere', l);
  }
  // Several places: the best tier wins whatever order the profile or the string has.
  assert.equal(segmentFor('Remote; Palo Alto, CA', segments), 'NorCal');
  assert.equal(segmentFor('Austin, TX; Remote', segments), 'Remote', 'an ungated segment beats a gated one with a higher pool');
  assert.equal(segmentFor('San Diego, CA; San Jose, CA', segments), 'NorCal');

  const norcal = regionOf('norcal');
  assert.equal(inRegion('San Diego, CA', norcal), false);
  assert.equal(inRegion('Palo Alto, CA', norcal), true);
  assert.equal(inRegion('San Diego, CA', regionOf('california')), true, 'the california preset is unchanged');
  assert.throws(() => segmentsOf({ scoring: { segments: [{ name: 'X', preset: 'nocal' }] } }), /unknown preset "nocal"/);
}

console.log('callback-score tests OK');
