import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, extractSkills } from '../skill-extract.mjs';
import { classifySkillGaps } from '../jd-skill-gap.mjs';

const cv = (spelling) => `## Skills\n\n- ${spelling}\n`;

for (const [spelling, canonical] of [
  ['ReactJS', 'React'],
  ['React.js', 'React'],
  ['Mongo', 'MongoDB'],
  ['Amazon Web Services', 'AWS'],
  ['Google Cloud Platform', 'GCP'],
  ['Google Cloud', 'GCP'],
  ['C Sharp', 'C#'],
  ['dotnet', '.NET'],
  ['Python3', 'Python'],
]) {
  test('canonical name: ' + spelling, () => {
    assert.equal(canonicalize(spelling), canonical);
  });
  test('CV spelling "' + spelling + '" satisfies JD "' + canonical + '"', () => {
    assert.deepEqual(classifySkillGaps([canonical], cv(spelling)).gap, []);
  });
  test('JD spelling "' + spelling + '" is satisfied by CV "' + canonical + '"', () => {
    assert.deepEqual(classifySkillGaps([spelling], cv(canonical)).gap, []);
  });
}

test('umbrella words stay out: "cloud" is not AWS', () => {
  assert.deepEqual(classifySkillGaps(['AWS'], cv('cloud')).gap, ['AWS']);
  assert.equal(extractSkills('- Cloud infrastructure').has('AWS'), false);
});

test('a board\'s "enable JavaScript" banner is page chrome, not a JavaScript ask', () => {
  assert.equal(extractSkills('Please enable Javascript in your browser for best experience. Firmware in C.').has('JavaScript'), false);
  assert.equal(extractSkills('Strong Python and JavaScript skills are required.').has('JavaScript'), true);
});
