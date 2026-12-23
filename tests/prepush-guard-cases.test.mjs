/**
 * More cases for scripts/prepush-guard.mjs, beside prepush-guard.test.mjs.
 * Every value here is made up. A `todo` is a gap the guard still has: its test
 * fails today, and node --test reports that without failing the run.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { privateStrings, scan } from "../scripts/prepush-guard.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const root = mkdtempSync(join(tmpdir(), "prepush-cases-"));
after(() => rmSync(root, { recursive: true, force: true }));
const repo = join(root, "repo");
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
mkdirSync(repo);
git("init", "-q", "-b", "main");
git("config", "user.email", "t@example.com");
git("config", "user.name", "t");
git("config", "commit.gpgsign", "false");
git("config", "core.autocrlf", "false");

const put = (path, body) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), body);
  git("add", path);
};
const commit = (message) => {
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
};
put("README.md", "hello\n");
put("notes/a.txt", "one\ntwo\nthree\nfour\n");
const base = commit("base");
mkdirSync(join(repo, "config"), { recursive: true });
writeFileSync(join(repo, "config", "private-strings.txt"), "Jane Doe\n");
const strings = privateStrings(repo);
const findings = () => scan(["HEAD", `^${base}`], { cwd: repo, strings, tip: "HEAD" }).join("\n");
beforeEach(() => git("reset", "-q", "--hard", base));

/* As the hook runs it: git's push line on stdin, the answer in the exit code. */
const push = (sha, cwd = repo) => spawnSync(process.execPath, [join(ROOT, "scripts", "prepush-guard.mjs")], {
  cwd, encoding: "utf8", input: `refs/heads/main ${sha} refs/heads/main ${"0".repeat(40)}\n`,
});

test("the hook stops a push with a finding and lets a clean one through", () => {
  put("lib/b.mjs", "export const b = 1;\n");
  assert.equal(push(commit("feat: b")).status, 0);
  put("lib/a.mjs", "// Jane Doe\n");
  const r = push(commit("feat: a"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lib\/a\.mjs adds a private string/);
});

test("a full name in a code comment refuses", () => {
  put("lib/a.mjs", "// Jane Doe asked for this\nexport const a = 1;\n");
  commit("feat: a");
  assert.match(findings(), /lib\/a\.mjs adds a private string/);
});

test("a private string added and then removed still refuses, since both commits are published", () => {
  put("lib/a.mjs", "// Jane Doe\n");
  commit("feat: a");
  git("rm", "-q", "lib/a.mjs");
  commit("fix: drop it");
  assert.match(findings(), /lib\/a\.mjs adds a private string/);
});

test("a private string that only a merge commit adds refuses", () => {
  git("switch", "-q", "-C", "side");
  put("side.txt", "side\n");
  commit("side");
  git("switch", "-q", "main");
  put("main.txt", "main\n");
  commit("main");
  git("merge", "-q", "--no-commit", "--no-ff", "side");
  put("main.txt", "main\nJane Doe\n");
  commit("Merge side");
  assert.match(findings(), /main\.txt adds a private string/);
});

test("a binary file in a user-layer folder refuses", { todo: "git show prints no +++ line for a binary file, so its path is never checked" }, () => {
  // Not .pdf: Git for Windows maps that to a text converter, which hides the gap there.
  put("output/resume.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
  commit("docs: add");
  assert.match(findings(), /output\/resume\.png is a user-layer file/);
});

test("a file renamed into a user-layer folder refuses", { todo: "a pure rename has no +++ line either" }, () => {
  mkdirSync(join(repo, "data"), { recursive: true });
  renameSync(join(repo, "notes", "a.txt"), join(repo, "data", "a.txt"));
  git("add", "notes/a.txt", "data/a.txt");
  commit("chore: move");
  assert.match(findings(), /data\/a\.txt is a user-layer file/);
});

test("a bearer token in source refuses", { todo: "no pattern for a bearer token" }, () => {
  put("lib/client.mjs", `const headers = { Authorization: "Bearer ${"a1b2c3d4".repeat(5)}" };\n`);
  commit("feat: client");
  assert.match(findings(), /lib\/client\.mjs adds what looks like/);
});

for (const [what, line] of [
  ["database ID", `database_id = "${"0".repeat(8)}-1111-2222-3333-${"4".repeat(12)}"`],
  ["Access audience tag", `ACCESS_AUD = "${"ab".repeat(32)}"`],
  ["Access team domain", 'ACCESS_TEAM_DOMAIN = "example.cloudflareaccess.com"'],
]) {
  test(`a Cloudflare ${what} refuses`, { todo: "caught only when listed in private-strings.txt" }, () => {
    put("cloud/wrangler.toml", `${line}\n`);
    commit("feat(cloud): config");
    assert.match(findings(), /cloud\/wrangler\.toml adds what looks like/);
  });
}

test("a private string on a line that starts with ++ refuses", { todo: "the added line reads as a +++ file header" }, () => {
  put("notes/b.txt", "++ Jane Doe\n");
  commit("docs: b");
  assert.match(findings(), /adds a private string/);
});

test("a user-layer file with an accent in its name refuses", { todo: "git quotes the path, so the folder check misses it" }, () => {
  put("data/r\u00e9sum\u00e9.txt", "x\n");
  commit("docs: add");
  assert.match(findings(), /is a user-layer file/);
});

test("a private string in a file name refuses", { todo: "only messages and added lines are checked" }, () => {
  put("notes/Jane Doe.txt", "x\n");
  commit("docs: add");
  assert.match(findings(), /private string/);
});

test("a push is refused when private-strings.txt is missing", { todo: "the guard only prints a warning" }, () => {
  put("lib/b.mjs", "export const b = 1;\n");
  const sha = commit("feat: b");
  const bare = join(root, "no-strings");
  execFileSync("git", ["clone", "-q", repo, bare]);
  execFileSync("git", ["remote", "remove", "origin"], { cwd: bare }); // else its refs count as published
  const r = push(sha, bare);
  assert.match(r.stderr, /missing or empty/);
  assert.notEqual(r.status, 0);
});

/* Real commits, for a clone that has them. PREPUSH_SHA_MAP names a file whose
   lines start with a commit that must never be pushed, PREPUSH_STRINGS_ROOT a
   folder holding config/private-strings.txt. Neither belongs in the repo, and
   a failure names commits only. */
const { PREPUSH_SHA_MAP: map, PREPUSH_STRINGS_ROOT: stringsRoot } = process.env;
const skip = map || stringsRoot ? false : "PREPUSH_SHA_MAP and PREPUSH_STRINGS_ROOT are not set";
const g = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
const listed = () => {
  const shas = readFileSync(map, "utf8").split(/\r?\n/).filter(Boolean).map((l) => l.trim().split(/\s+/)).filter(([a, b]) => a !== b).map(([a]) => a);
  assert.ok(shas.length > 0, "the map lists no commit");
  return shas;
};

test("each listed commit, or a listed ancestor of it, has a finding", { skip }, (t) => {
  const old = listed();
  const real = privateStrings(stringsRoot);
  assert.ok(real.length > 0, "PREPUSH_STRINGS_ROOT holds no private strings");
  const found = scan(["--no-walk", ...old], { cwd: ROOT, strings: real, tip: old[0] });
  // A push publishes a commit with its ancestors, so one finding stops them all.
  const own = new Set(found.filter((f) => /private string/.test(f)).map((f) => f.slice(0, 9)));
  t.diagnostic(`${own.size} of ${old.length} have a finding of their own`);
  const parents = new Map(g("rev-list", "--no-walk", "--parents", ...old).split("\n").filter(Boolean).map((l) => l.split(" ")).map(([c, ...ps]) => [c, ps]));
  const memo = new Map();
  const stopped = (sha) => {
    if (!parents.has(sha)) return false;
    if (!memo.has(sha)) memo.set(sha, own.has(sha.slice(0, 9)) || parents.get(sha).some(stopped));
    return memo.get(sha);
  };
  assert.deepEqual(old.filter((sha) => !stopped(sha)).map((sha) => sha.slice(0, 9)), []);
});

/* The guard skips whatever a remote ref already holds, so the case above only
   describes a real push once this one passes too. */
test("no remote ref holds a listed commit", { skip, todo: skip ? undefined : "true only after the remote is replaced and stale refs are pruned" }, () => {
  const old = listed();
  const open = new Set(g("rev-list", ...old, "--not", "--remotes").split("\n"));
  assert.equal(old.filter((sha) => !open.has(sha)).length, 0);
});
