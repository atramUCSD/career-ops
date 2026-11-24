// readParsed must reuse a parse while the file is unchanged and re-parse as
// soon as its size or mtime moves, or the inbox would show stale rows.
//
// Run:  node --test tests/lib/stat-cache.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readParsed } from "../../src/lib/stat-cache.mjs";

test("reuses the parse until the file changes, then re-parses", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stat-cache-"));
  try {
    const file = path.join(dir, "pipeline.md");
    let calls = 0;
    const parse = (text) => { calls++; return text.split("\n"); };

    assert.equal(readParsed(file, parse), null);

    fs.writeFileSync(file, "a\nb");
    const first = readParsed(file, parse);
    assert.deepEqual(first, ["a", "b"]);
    assert.equal(readParsed(file, parse), first);
    assert.equal(calls, 1);

    // Same size, different content: only the mtime tells them apart.
    fs.writeFileSync(file, "c\nd");
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    assert.deepEqual(readParsed(file, parse), ["c", "d"]);
    assert.equal(calls, 2);

    fs.rmSync(file);
    assert.equal(readParsed(file, parse), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
