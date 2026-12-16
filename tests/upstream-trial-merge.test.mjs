import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatReport, trialMerge } from '../upstream-trial-merge.mjs';

Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' });
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd, file, text) => { writeFileSync(join(cwd, file), text); git(cwd, 'add', file); git(cwd, 'commit', '-q', '-m', text); };

function repos() {
  const base = mkdtempSync(join(tmpdir(), 'trial-merge-test-'));
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  const up = join(base, 'up');
  git(base, 'clone', '-q', remote, up);
  git(up, 'checkout', '-q', '-b', 'main');
  commit(up, 'a.txt', 'base\n');
  git(up, 'push', '-q', 'origin', 'main');
  const fork = join(base, 'fork');
  git(base, 'clone', '-q', remote, fork);
  return { base, up, fork };
}

test('a conflicting upstream is reported and the checkout is left exactly as it was', () => {
  const { base, up, fork } = repos();
  try {
    commit(up, 'a.txt', 'upstream\n');
    git(up, 'push', '-q', 'origin', 'main');
    commit(fork, 'a.txt', 'fork\n');
    const head = git(fork, 'rev-parse', 'HEAD');
    const result = trialMerge({ root: fork, remote: 'origin', branch: 'main' });
    assert.equal(result.ok, true);
    assert.equal(result.clean, false);
    assert.deepEqual(result.conflicts, ['a.txt']);
    assert.equal(result.behind, 1);
    assert.equal(git(fork, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(join(fork, 'a.txt'), 'utf-8').replace(/\r\n/g, '\n'), 'fork\n');
    assert.equal(git(fork, 'status', '--porcelain'), '');
    assert.equal(git(fork, 'worktree', 'list').split('\n').length, 1, 'the trial worktree is removed');
    assert.match(formatReport(result, { remote: 'origin', at: 'T' }), /1 file\(s\) conflict[\s\S]*`a\.txt`/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a non-conflicting upstream merges cleanly and nothing is committed', () => {
  const { base, up, fork } = repos();
  try {
    commit(up, 'b.txt', 'upstream only\n');
    git(up, 'push', '-q', 'origin', 'main');
    commit(fork, 'c.txt', 'fork only\n');
    const head = git(fork, 'rev-parse', 'HEAD');
    const result = trialMerge({ root: fork, remote: 'origin', branch: 'main' });
    assert.equal(result.clean, true);
    assert.equal(git(fork, 'rev-parse', 'HEAD'), head);
    assert.match(formatReport(result, { remote: 'origin', at: 'T' }), /Merges cleanly/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an unreachable remote is a report, not a throw', () => {
  const { base, fork } = repos();
  try {
    const result = trialMerge({ root: fork, remote: 'nowhere', branch: 'main' });
    assert.equal(result.ok, false);
    assert.match(formatReport(result), /Not run: git fetch nowhere main failed/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a merge that fails without conflicts is a failed run, not a clean zero', () => {
  const { base, fork } = repos();
  try {
    // An unrelated history: git refuses to merge it and leaves nothing unmerged.
    const other = join(base, 'other');
    git(base, 'init', '-q', '-b', 'main', other);
    commit(other, 'z.txt', 'unrelated\n');
    git(fork, 'remote', 'add', 'other', other);
    const result = trialMerge({ root: fork, remote: 'other', branch: 'main' });
    assert.equal(result.ok, false);
    assert.match(result.error, /git merge failed/);
    assert.equal(git(fork, 'worktree', 'list').split('\n').length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
