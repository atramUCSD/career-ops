import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { snapshot } from '../snapshot-data.mjs';

test('snapshot gzips the data files into a dated folder and keeps the newest N', () => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-'));
  try {
    mkdirSync(join(root, 'data'));
    writeFileSync(join(root, 'data', 'pipeline.md'), '## Pending\n');
    for (const day of ['2026-11-01', '2026-11-08']) snapshot(root, { day, keep: 2 });
    const { written, removed } = snapshot(root, { day: '2026-11-15', keep: 2 });
    assert.deepEqual(written, ['pipeline.md']);
    assert.deepEqual(removed, ['2026-11-01']);
    assert.deepEqual(readdirSync(join(root, 'data', 'snapshots')).sort(), ['2026-11-08', '2026-11-15']);
    assert.equal(gunzipSync(readFileSync(join(root, 'data', 'snapshots', '2026-11-15', 'pipeline.md.gz'))).toString(), '## Pending\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
