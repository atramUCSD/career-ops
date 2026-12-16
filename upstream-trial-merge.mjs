#!/usr/bin/env node
/**
 * upstream-trial-merge.mjs — try merging upstream/main into HEAD in a throwaway
 * worktree, write output/upstream-trial-merge.md, then delete the worktree.
 *
 * Never commits, pushes, or touches the checkout's own tree or branches. With
 * rerere on, the trial also records conflict preimages, so a resolution made in
 * the real merge later is replayed. Fork-only; the Sunday sweep runs it.
 *
 *   node upstream-trial-merge.mjs [--remote upstream] [--branch main]
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainModule } from './lib/is-main-module.mjs';

// A GIT_DIR or GIT_WORK_TREE inherited from the caller would aim the merge at
// the real checkout whatever the cwd, so no GIT_* variable is passed on.
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, timeout: 300_000, env: cleanEnv() });
const lines = (r) => String(r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);

/**
 * @returns {{ok: true, head: string, target: string, behind: number, clean: boolean, conflicts: string[], remaining: string[]} | {ok: false, error: string}}
 */
export function trialMerge({ root = process.cwd(), remote = 'upstream', branch = 'main', run = git } = {}) {
  const fetch = run(['fetch', '--quiet', '--no-tags', remote, branch], root);
  if (fetch.status !== 0) return { ok: false, error: `git fetch ${remote} ${branch} failed: ${String(fetch.stderr || '').trim()}` };
  const ref = `${remote}/${branch}`;
  const head = lines(run(['rev-parse', '--short', 'HEAD'], root))[0] || '?';
  const target = lines(run(['rev-parse', '--short', ref], root))[0] || '?';
  const behind = Number(lines(run(['rev-list', '--count', `HEAD..${ref}`], root))[0]) || 0;
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-trial-merge-'));
  const add = run(['worktree', 'add', '--detach', '--quiet', dir, 'HEAD'], root);
  if (add.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    return { ok: false, error: `git worktree add failed: ${String(add.stderr || '').trim()}` };
  }
  try {
    const merge = run(['-c', 'user.name=trial-merge', '-c', 'user.email=trial-merge@localhost', 'merge', '--no-commit', '--no-ff', ref], dir);
    const conflicts = lines(run(['diff', '--name-only', '--diff-filter=U'], dir));
    // Conflicts rerere could not replay from an earlier resolution.
    const remaining = conflicts.length ? lines(run(['rerere', 'remaining'], dir)) : [];
    run(['merge', '--abort'], dir);
    // A merge that failed with nothing unmerged (a timeout, unrelated
    // histories) is not a conflict count of zero.
    if (merge.status !== 0 && !conflicts.length) {
      return { ok: false, error: `git merge failed: ${String(merge.stderr || merge.error?.message || `exit ${merge.status}`).trim()}` };
    }
    return { ok: true, head, target, behind, clean: merge.status === 0, conflicts, remaining };
  } finally {
    run(['worktree', 'remove', '--force', dir], root);
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.error(`trial worktree folder left at ${dir} (${err?.code || err})`);
    }
    run(['worktree', 'prune'], root);
  }
}

export function formatReport(result, { remote = 'upstream', branch = 'main', at = new Date().toISOString() } = {}) {
  const head = `# Upstream trial merge\n\n${at} · ${remote}/${branch}\n\n`;
  if (!result.ok) return `${head}Not run: ${result.error}\n`;
  const summary = `HEAD ${result.head} is ${result.behind} commit(s) behind ${remote}/${branch} (${result.target}).\n\n`;
  if (result.clean) return `${head}${summary}Merges cleanly. Nothing was committed.\n`;
  const list = (paths) => paths.map((p) => `- \`${p}\``).join('\n');
  const left = result.remaining.length
    ? `\n\nStill needing a hand after rerere (${result.remaining.length}):\n\n${list(result.remaining)}`
    : '\n\nrerere replayed an earlier resolution for every one.';
  return `${head}${summary}${result.conflicts.length} file(s) conflict. Nothing was committed.\n\n${list(result.conflicts)}${left}\n`;
}

const USAGE = `Usage: node upstream-trial-merge.mjs [--remote upstream] [--branch main]

Merges <remote>/<branch> into HEAD in a throwaway worktree with --no-commit,
writes output/upstream-trial-merge.md, then aborts and removes the worktree.
Never commits, pushes, or touches this checkout's tree or branches.`;

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
  const remote = opt('--remote', 'upstream');
  const branch = opt('--branch', 'main');
  const result = trialMerge({ remote, branch });
  mkdirSync('output', { recursive: true });
  writeFileSync(join('output', 'upstream-trial-merge.md'), formatReport(result, { remote, branch }));
  console.log(result.ok ? (result.clean ? `trial merge clean (${result.behind} behind)` : `trial merge: ${result.conflicts.length} conflict(s), ${result.remaining.length} after rerere`) : result.error);
  process.exit(result.ok ? 0 : 1);
}
