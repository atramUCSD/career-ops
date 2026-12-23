#!/usr/bin/env node
/**
 * Pre-push privacy guard for the public fork. A push to a public repo cannot
 * be taken back, so this runs before it, over every commit the push would
 * publish, and refuses the push when one of them:
 *   - adds or changes a user-layer file (cv.md, config/profile.yml,
 *     config/alerts.yml, portals.yml, .env*, data/, reports/, output/, jds/,
 *     interview-prep/, profiles/ other than profiles/example/)
 *   - leaves .claude/settings.json with an allow rule that reads any file
 *   - adds a line or a file name, or has a commit message, containing a string
 *     from the gitignored config/private-strings.txt (one per line, # comments)
 *   - adds a line that looks like a credential or a Cloudflare account ID
 * It also refuses when config/private-strings.txt is missing or empty.
 *
 * As a hook (.githooks/pre-push, enabled with `git config core.hooksPath <full path>/.githooks`)
 * it reads git's "<local ref> <local sha> <remote ref> <remote sha>" lines on
 * stdin. By hand:
 *   node scripts/prepush-guard.mjs --ref feat/x       commits on feat/x not on any remote
 *   node scripts/prepush-guard.mjs --range a..b       an explicit range
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMainModule } from "../lib/is-main-module.mjs";

const ZERO = /^0+$/;
const USER_LAYER = /^(?:cv\.md|config\/(?:profile|alerts)\.yml|portals\.yml|\.env(?!\.example$|rc$).*|(?:data|reports|output|jds|interview-prep)\/(?!(?:.*\/)?(?:\.gitkeep|README\.md)$).+|profiles\/(?!example\/).+)$/;
const CREDENTIAL = [
  ["an sk- API key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["a Google refresh token", /\b1\/\/0[A-Za-z0-9_-]{30,}/],
  ["a Google OAuth client secret", /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a Cloudflare client secret", /\b(?:CF_ACCESS_CLIENT_SECRET|cf-access-client-secret)\s*[:=]\s*["']?[A-Za-z0-9]{32,}/i],
  ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/],
  ["a Cloudflare database ID", /\bdatabase_id["']?\s*[:=]\s*["']?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i],
  ["an Access audience tag", /\b\w*AUD["']?\s*[:=]\s*["']?[0-9a-f]{64}\b/i],
  ["an Access team domain", /\b[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com\b/i],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
// An allow rule that reads everything: Read(**), Read(//**), Read(~/**), Read(C:/**) and the like.
const READ_ANY = /^Read\((?:\*\*|\/\/\*\*|~\/\*\*|\/\*\*|[A-Za-z]:[\\/]\*\*|\/\/[A-Za-z]:\/\*\*)\)$/;

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 30 });

/**
 * Strings from config/private-strings.txt as whole-word, case-blind patterns,
 * so a name does not match a longer word that contains it; none when the file
 * is absent.
 * @returns {{text: string, re: RegExp}[]}
 */
export function privateStrings(root) {
  const file = join(root, "config", "private-strings.txt");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
    .map((text) => ({ text, re: new RegExp(`(?<![\\p{L}\\p{N}])${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu") }));
}

/**
 * Findings for the commits in `revs` (git rev-list arguments).
 * @param {string[]} revs
 * @param {{cwd: string, strings: {text: string, re: RegExp}[], tip?: string}} opts
 * @returns {string[]}
 */
export function scan(revs, { cwd, strings, tip }) {
  const findings = [];
  const commits = git(["rev-list", ...revs], cwd).split("\n").filter(Boolean);
  if (!commits.length) return findings;
  for (const c of commits) {
    const short = c.slice(0, 9);
    const msg = git(["log", "-1", "--format=%B", c], cwd);
    for (const s of strings) if (s.re.test(msg)) findings.push(`${short}: the commit message contains a private string ("${s.text}")`);
    // -m: a merge's own changes count too; --first-parent keeps it to what the merge brought in.
    const show = ["show", "-m", "--first-parent", "--format=", "--diff-filter=ACMRT"];
    // Paths come from their own list: a binary file or a pure rename has no +++ line, and -z leaves names unquoted.
    for (const path of git([...show, "--name-only", "-z", c], cwd).split("\0").filter(Boolean)) {
      if (USER_LAYER.test(path)) findings.push(`${short}: ${path} is a user-layer file`);
      for (const s of strings) if (s.re.test(path)) findings.push(`${short}: the file name ${path} contains a private string ("${s.text}")`);
    }
    const out = git([...show, "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--text", c], cwd);
    let file = "";
    let inHunk = false; // an added line can itself start with "++ ", so "+++ " is a header only outside a hunk
    for (const line of out.split("\n")) {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@ ")) inHunk = true;
      if (!inHunk) {
        if (line.startsWith("+++ ")) file = line.replace(/^\+\+\+ (?:b\/)?/, "").trimEnd();
        continue;
      }
      if (!line.startsWith("+")) continue;
      const added = line.slice(1);
      for (const s of strings) if (s.re.test(added)) findings.push(`${short}: ${file} adds a private string ("${s.text}")`);
      for (const [what, re] of CREDENTIAL) if (re.test(added)) findings.push(`${short}: ${file} adds what looks like ${what}`);
    }
  }
  // The settings file as the push leaves it, not each step on the way.
  const head = tip ?? commits[0];
  let settings = null;
  try {
    settings = JSON.parse(git(["show", `${head}:.claude/settings.json`], cwd));
  } catch {
    // absent or unparsable: nothing to check
  }
  for (const rule of settings?.permissions?.allow ?? []) {
    if (READ_ANY.test(String(rule))) findings.push(`${head.slice(0, 9)}: .claude/settings.json allows ${rule}; personal permissions belong in settings.local.json`);
  }
  return [...new Set(findings)];
}

/** rev-list arguments for one line of git's pre-push input, or null to skip it. */
export function revsForPush(line) {
  const [, localSha, , remoteSha] = line.trim().split(/\s+/);
  if (!localSha || ZERO.test(localSha)) return null; // a delete publishes nothing
  return remoteSha && !ZERO.test(remoteSha) ? [localSha, `^${remoteSha}`, "--not", "--remotes"] : [localSha, "--not", "--remotes"];
}

const USAGE = "usage: node scripts/prepush-guard.mjs [--ref <branch> | --range <a..b>]\n       (as .githooks/pre-push, git's push lines on stdin)";

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const cwd = git(["rev-parse", "--show-toplevel"]).trim();
  // A linked worktree has no copy of the gitignored list, so the main checkout's is used there.
  const own = privateStrings(cwd);
  const strings = own.length ? own : privateStrings(dirname(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()));
  const runs = [];
  const at = (flag) => argv[argv.indexOf(flag) + 1];
  if (argv.includes("--ref")) runs.push({ revs: [at("--ref"), "--not", "--remotes"], tip: at("--ref") });
  else if (argv.includes("--range")) runs.push({ revs: [at("--range")], tip: at("--range").split("..").pop() });
  else {
    const input = readFileSync(0, "utf8");
    for (const line of input.split("\n")) {
      const revs = revsForPush(line);
      if (revs) runs.push({ revs, tip: revs[0] });
    }
  }
  if (!runs.length) return 0;
  if (!strings.length) {
    console.error("prepush-guard: refusing the push: config/private-strings.txt is missing or empty, so private strings cannot be checked.");
    return 1;
  }
  const findings = runs.flatMap((r) => scan(r.revs, { cwd, strings, tip: r.tip }));
  if (!findings.length) return 0;
  console.error(`prepush-guard: refusing the push (${findings.length} finding${findings.length === 1 ? "" : "s"}):`);
  for (const f of findings) console.error(`  ${f}`);
  return 1;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
