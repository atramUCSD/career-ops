// swarm stops after a scan in which every board failed, so runner.mjs alert()
// takes its "the scan step failed, so no alert went out" branch instead of
// mailing what reads as a quiet day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE, ROOT, rmSync } from './helpers.mjs';

test('a scan that read no board stops swarm with exit 2 before liveness', t => {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-scan-failure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'data'));
  mkdirSync(join(dir, 'local'));
  writeFileSync(join(dir, 'data', 'pipeline.md'), '# Pipeline\n\n## Pending\n\n## Processed\n');
  writeFileSync(join(dir, 'local', 'fail.mjs'), 'process.exitCode = 1;\n');
  writeFileSync(join(dir, 'portals.yml'), `title_filter:
  positive: ["Designer"]
tracked_companies:
  - name: Broken
    careers_url: https://careers.example.com/jobs
    parser:
      command: node
      script: local/fail.mjs
`);
  const r = spawnSync(NODE, [join(ROOT, 'swarm.mjs'), '--scan'], {
    cwd: dir, encoding: 'utf8', timeout: 90_000,
    env: { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PORTALS: join(dir, 'portals.yml') },
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 2, out.slice(-800));
  assert.match(out, /scan\.mjs exited 2/);
  assert.doesNotMatch(out, /stage 2 — liveness/);
});
