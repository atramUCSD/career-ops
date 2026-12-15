import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cachedByStamp, digestStamp } from "../../src/lib/digest-cache.mjs";

test("the digest is recomputed only when a data or config file changes", () => {
  const root = mkdtempSync(join(tmpdir(), "digest-"));
  try {
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data", "pipeline.md"), "a");
    let runs = 0;
    const get = () => cachedByStamp(root, digestStamp(root), () => ++runs);
    assert.equal(get(), 1);
    assert.equal(get(), 1, "same files: cached");
    writeFileSync(join(root, "data", "pipeline.md"), "ab");
    assert.equal(get(), 2, "an edited data file recomputes");
    writeFileSync(join(root, "data", "pruned-log.tsv"), "x");
    assert.equal(get(), 3, "a new data file recomputes");
    const later = new Date(Date.now() + 60_000);
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "alerts.yml"), "to: a");
    utimesSync(join(root, "config", "alerts.yml"), later, later);
    assert.equal(get(), 4, "a config file recomputes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
