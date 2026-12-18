import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkplacePolicy } from '../providers/_country.mjs';

// Bay Area city names that also exist in other states. Without onsite_states
// each of these passed as a Northern California office (2026-12-17: Berkeley, MO).
const base = { onsite_locations: ['Berkeley', 'Fremont', 'Alameda', 'San Francisco', 'Bay Area', 'San Mateo'], remote_countries: ['United States'] };
const ca = buildWorkplacePolicy({ ...base, onsite_states: ['California'] });
const anyState = buildWorkplacePolicy(base);

test('a listed city in another state is rejected once onsite_states is set', () => {
  for (const loc of ['Berkeley, MO', 'Berkeley, Missouri', 'Berkeley, Missouri, United States', 'USA - Berkeley, MO', 'In-Office · Berkeley, MO, USA', 'Fremont, NE', 'Alameda, NM', 'Berkeley Heights, NJ', 'San Mateo, FL']) {
    assert.equal(ca(loc, 'Engineer').eligible, false, loc);
    assert.equal(anyState(loc, 'Engineer').eligible, true, `${loc} passes without onsite_states`);
  }
});

test('the same city in an allowed state, or with no state named, still passes', () => {
  for (const loc of ['Berkeley, CA', 'Berkeley, California', 'Berkeley, California, United States', 'Berkeley', 'San Francisco Bay Area', 'Berkeley, MO; Berkeley, CA',
    // Multi-city postings: the other city's state belongs to that city.
    'San Francisco, CA • New York, NY • United States', 'Hybrid - San Francisco, New York City', 'Seattle, San Francisco, New York',
    'CA - San Francisco, WA - Seattle, NY - New York City', 'San Francisco, WA - Seattle']) {
    assert.equal(ca(loc, 'Engineer').eligible, true, loc);
  }
});

test('onsite_states takes names or USPS codes and refuses anything else', () => {
  assert.equal(buildWorkplacePolicy({ ...base, onsite_states: ['ca'] })('Fremont, NE', 'Engineer').eligible, false);
  assert.throws(() => buildWorkplacePolicy({ ...base, onsite_states: ['Calif'] }), /not a US state/);
  assert.throws(() => buildWorkplacePolicy({ ...base, onsite_states: 'California' }), /must be a list/);
});
