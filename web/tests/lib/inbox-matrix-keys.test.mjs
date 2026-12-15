import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

// Matrix renders only the picked dot, so the list cursor's row is off screen.
test("in Matrix view the list keys do nothing before they can act on a row", () => {
  const triage = readFileSync(join(root, "src/components/inbox/inbox-triage.tsx"), "utf8");
  const guard = triage.indexOf('current.view === "matrix"');
  assert.ok(guard > 0, "the key handler checks the view");
  assert.ok(guard < triage.indexOf('if (command === "next"'), "before j/k move the cursor");
  assert.ok(guard < triage.indexOf("current.save(row.job)"), "before s saves");
  assert.ok(guard < triage.indexOf("current.skip(row.job)"), "before x skips");
});
