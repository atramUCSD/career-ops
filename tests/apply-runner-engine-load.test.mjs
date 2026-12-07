/**
 * apply-runner/run.mjs runs the dashboard's TypeScript engine under plain Node
 * (type stripping plus its own @/ resolve hook). A Next-only import, non-erasable
 * TS syntax or an alias change in that import graph breaks every unattended prep
 * without touching any apply-runner test, so this loads the graph and checks
 * every engine member run.mjs calls. No browser is launched.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDraftModules, loadEngine } from "../apply-runner/run.mjs";

const ENGINE = [
  "openSession", "getSession", "closeSession", "fillSession", "verifyFill", "resolveSessionCv",
  "findApplication", "findReportFile", "readReport", "readMemory", "profilePreamble",
  "careerOpsRoot", "userRoot", "spawnEnv",
];
const DRAFT = [
  "resolveCliOrFallback", "runPlanner", "buildAnswerPrompt", "applyCvSource", "profileRef",
  "guardAiDirectedAnswers", "blankUnknownDraft", "extractJsonObject",
];

test("the web engine and the planner chain load under plain Node", async () => {
  const engine = await loadEngine();
  for (const name of ENGINE) assert.equal(typeof engine[name], "function", `engine.${name}`);
  const draft = await loadDraftModules();
  for (const name of DRAFT) assert.equal(typeof draft[name], "function", name);
});
