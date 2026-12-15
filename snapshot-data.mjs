#!/usr/bin/env node
/**
 * snapshot-data.mjs — gzip a dated copy of the files the scanner and the
 * prunes rewrite, so a bad prune, compaction or torn write can be undone.
 *
 * Fork-only (config/local-paths.txt). Run weekly by the sweep in runner.mjs,
 * before prune-pipeline and compact-data touch anything.
 *
 *   node snapshot-data.mjs [--keep 6]
 *
 * data/ is gitignored, so these files have no other history. Each run writes
 * data/snapshots/<YYYY-MM-DD>/<name>.gz and deletes all but the newest --keep
 * dated folders. A file that is absent is skipped.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { writeFileAtomic } from './tracker-utils.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

export const SNAPSHOT_FILES = ['scan-history.tsv', 'pipeline.md', 'expired-jobs.md', 'ui-state.json', 'applications.md'];
const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/;

export function snapshot(root, { day = new Date().toISOString().slice(0, 10), keep = 6 } = {}) {
  const base = join(root, 'data', 'snapshots');
  const dir = join(base, day);
  const written = [];
  for (const name of SNAPSHOT_FILES) {
    const file = join(root, 'data', name);
    if (!existsSync(file)) continue;
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(join(dir, `${name}.gz`), gzipSync(readFileSync(file)));
    written.push(name);
  }
  const removed = existsSync(base)
    ? readdirSync(base).filter((n) => DAY_DIR.test(n)).sort().reverse().slice(Math.max(1, keep))
    : [];
  for (const old of removed) rmSync(join(base, old), { recursive: true, force: true });
  return { dir, written, removed };
}

export function main(argv = process.argv.slice(2), root = getCareerOpsRoot()) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node snapshot-data.mjs [--keep 6]');
    return 0;
  }
  const i = argv.indexOf('--keep');
  const keep = i >= 0 ? Number(argv[i + 1]) : 6;
  if (!Number.isInteger(keep) || keep < 1) {
    console.error('snapshot-data: --keep takes a whole number of at least 1');
    return 1;
  }
  const { dir, written, removed } = snapshot(root, { keep });
  console.log(`snapshot: ${written.length} files to ${dir}${removed.length ? `, removed ${removed.join(', ')}` : ''}`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main());
