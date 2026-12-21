import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDomainFilter, buildTitleFilter, foldContentText } from '../title-keywords.mjs';
import { matchedTitleKeywords } from '../scan.mjs';

const DASHES = ['-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\u2212', ' - ', ' '];
const PAIRS = [['front-end', 'Front', 'End Engineer'], ['forward deployed', 'Forward', 'Deployed Engineer'], ['full stack', 'Full', 'Stack Developer']];

test('a dash and a space are the same separator, on either side', () => {
  for (const [keyword, left, right] of PAIRS) {
    for (const dash of DASHES) {
      const title = `${left}${dash}${right}`;
      for (const spelled of [keyword, keyword.replace(/[- ]/, dash)]) {
        assert.equal(buildTitleFilter({ positive: [spelled] })(title), true, `${JSON.stringify(spelled)} / ${JSON.stringify(title)}`);
        assert.equal(buildTitleFilter({ positive: ['engineer', 'developer'], negative: [spelled] })(title), false, `negative ${JSON.stringify(spelled)}`);
      }
    }
  }
  assert.deepEqual(matchedTitleKeywords('Front End Engineer', { positive: ['Front-End'] }), ['Front-End'], 'reported as written');
  assert.equal(buildDomainFilter(['health-tech'])('Health Tech Platform'), true);
});

test('a spelling with no separator still needs its own keyword', () => {
  assert.equal(buildTitleFilter({ positive: ['front-end'] })('Frontend Engineer'), false);
  assert.equal(buildTitleFilter({ positive: ['frontend'] })('Front-End Engineer'), false);
});

test('a single letter before the dash does not match inside a longer word', () => {
  const filter = buildTitleFilter({ positive: ['engineer', 'designer'], negative: ['e-learning'] });
  assert.equal(filter('Machine Learning Engineer'), true);
  assert.equal(filter('E-Learning Designer'), false);
  assert.equal(filter('Senior e learning Designer'), false);
});

test('a dashed keyword does not match across a word break', () => {
  const filter = buildTitleFilter({ positive: ['engineer', 'developer'], negative: ['co-op', 'on-site', 'on-call'] });
  assert.equal(filter('Cisco Operations Engineer'), true);
  assert.equal(filter('Automation Site Reliability Engineer'), true);
  assert.equal(filter('Python Call Routing Developer'), true);
  assert.equal(filter('Software Engineer Co-op'), false);
  assert.equal(filter('On Site Support Engineer'), false);
  assert.equal(filter('On-Call Engineer'), false);
  assert.equal(buildTitleFilter({ positive: ['front-end'] })('Senior Front-Ender'), true, 'the last word may run on');
});

test('description matching keeps its own dash rule', () => {
  assert.equal(foldContentText('Customer\u2011Facing  5\u20137 years'), 'customer-facing 5\u20137 years');
});
