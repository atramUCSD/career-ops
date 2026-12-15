import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

// A profile session (Vivian's) must get its own regions, seniority and fit
// targets in the inbox, not the owner's.
test("readTriageProfile reads the active user's profile.yml", () => {
  const src = readFileSync(join(root, "src/lib/career-ops.ts"), "utf8");
  const body = src.slice(src.indexOf("export function readTriageProfile"), src.indexOf("export function readTriageProfile") + 400);
  assert.match(body, /getProfilePath\(userRoot\(\)\)/);
  assert.doesNotMatch(body, /careerOpsRoot\(\)/);
});
