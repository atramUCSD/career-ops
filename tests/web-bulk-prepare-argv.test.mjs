// Fork-only. Moved out of test-all.mjs section 55.6 on 2026-12-10, when upstream's
// inline-check ratchet (F218) left no room for it. Same rule as there: the
// bulk-prepare path inherits the #2185 pdf write-scope freeze, so the prepare
// route spells no tool flag and builds no argv itself, and prepare-fanout.mjs is
// the ONE claudeCliArgs call site, passing the literal `tailor` kind. A remapped
// kind there would hand the batch another kind's scope while every value check
// in 55.6 stays green.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, stripJsComments } from './helpers.mjs';

const webLib = join(ROOT, 'web', 'src', 'lib');
const preparePaths = {
  'api/prepare/route.ts': { file: join(ROOT, 'web', 'src', 'app', 'api', 'prepare', 'route.ts'), callSites: 0 },
  'prepare-fanout.mjs': { file: join(webLib, 'prepare-fanout.mjs'), callSites: 1 },
};

test('web bulk-prepare delegates its whole argv: no tool flag spelled, one tailor-kind call site (#2185)', (t) => {
  if (!existsSync(join(ROOT, 'web'))) return t.skip('web/ not present in this checkout');
  const missing = Object.entries(preparePaths).filter(([, p]) => !existsSync(p.file)).map(([name]) => name);
  // web/ IS here, so a missing file is a move, not an absence.
  assert.deepEqual(missing, [], `${missing.join(', ')} is missing: the bulk-prepare argv delegation cannot verify (was it moved?)`);
  const problems = [];
  for (const [name, { file, callSites }] of Object.entries(preparePaths)) {
    const code = stripJsComments(readFileSync(file, 'utf-8'))
      .split('\n')
      .filter((l) => !/^\s*import\b/.test(l))
      .join('\n');
    const spelled = ['--allowedTools', '--disallowedTools', '--permission-mode'].filter((flag) => code.includes(flag));
    if (spelled.length > 0) problems.push(`${name} spells ${spelled.join(', ')} itself`);
    const sites = (code.match(/claudeCliArgs\s*\(/g) ?? []).length;
    if (sites !== callSites) problems.push(`${name} builds argv at ${sites} site(s), expected ${callSites}`);
    if (callSites === 1 && !/claudeCliArgs\s*\(\s*\{\s*kind:\s*"tailor"\s*,/.test(code)) {
      problems.push(`${name} does not pass the literal "tailor" kind to claudeCliArgs`);
    }
  }
  assert.deepEqual(problems, [], `bulk-prepare no longer delegates its argv: ${problems.join('; ')}`);
});
