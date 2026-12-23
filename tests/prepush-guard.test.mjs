/**
 * scripts/prepush-guard.mjs: a push to the public fork is refused when a
 * commit it would publish carries user-layer files, private strings, a
 * credential, or a settings file that reads everything.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { privateStrings, revsForPush, scan } from "../scripts/prepush-guard.mjs";

const root = mkdtempSync(join(tmpdir(), "prepush-guard-"));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
mkdirSync(repo);
git("init", "-q", "-b", "main");
git("config", "user.email", "t@example.com");
git("config", "user.name", "t");
git("config", "commit.gpgsign", "false");
const commit = (files, message) => {
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), body);
    git("add", p);
  }
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};
const base = commit({ "README.md": "hello\n" }, "base");
execFileSync("git", ["init", "-q", "--bare", join(root, "origin.git")]);
git("remote", "add", "origin", join(root, "origin.git"));
git("push", "-q", "origin", "main");

mkdirSync(join(repo, "config"), { recursive: true });
writeFileSync(join(repo, "config", "private-strings.txt"), "# names\nJane Doe\n");
const strings = privateStrings(repo);
const findingsFor = (tip) => scan([tip, "--not", "--remotes"], { cwd: repo, strings, tip });

test("a clean commit and a .gitkeep pass", () => {
  const tip = commit({ "lib/a.mjs": "export const a = 1;\n", "data/.gitkeep": "" }, "feat: a");
  assert.deepEqual(findingsFor(tip), []);
});

test("a user-layer file, a private string and a credential each refuse", () => {
  const tip = commit({ "cv.md": "# CV\n", "notes.md": "Ask jane doe first.\nkey sk-ant-abcdefghijklmnopqrstuvwxyz\n" }, "chore: notes");
  const f = findingsFor(tip).join("\n");
  assert.match(f, /cv\.md is a user-layer file/);
  assert.match(f, /notes\.md adds a private string \("Jane Doe"\)/);
  assert.match(f, /looks like an sk- API key/);
});

test("a private string in a commit message refuses, and a longer word does not", () => {
  git("reset", "-q", "--keep", base);
  const named = commit({ "b.txt": "b\n" }, "fix: Jane Doe's inbox");
  assert.match(findingsFor(named).join("\n"), /commit message contains a private string/);
  git("reset", "-q", "--keep", base);
  const longer = commit({ "c.txt": "Jane Doesburg\n" }, "fix: Jane Doesburg");
  assert.deepEqual(findingsFor(longer), []);
});

test("a settings.json that allows reading everything refuses", () => {
  git("reset", "-q", "--keep", base);
  const tip = commit({ ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Read(//**)", "Bash(npm test)"] } }) }, "chore: settings");
  assert.match(findingsFor(tip).join("\n"), /allows Read\(\/\/\*\*\)/);
});

test("pre-push input lines map to the commits the push would publish", () => {
  const z = "0".repeat(40);
  assert.equal(revsForPush(`(delete) ${z} refs/heads/x ${"a".repeat(40)}`), null);
  assert.deepEqual(revsForPush(`refs/heads/x ${"b".repeat(40)} refs/heads/x ${z}`), ["b".repeat(40), "--not", "--remotes"]);
  assert.deepEqual(revsForPush(`refs/heads/x ${"b".repeat(40)} refs/heads/x ${"a".repeat(40)}`), ["b".repeat(40), `^${"a".repeat(40)}`, "--not", "--remotes"]);
});
