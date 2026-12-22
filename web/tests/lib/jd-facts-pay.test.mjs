import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJdFactsPay } from "../../src/lib/jd-facts-pay.mjs";

test("jd-facts pay becomes the scan's pay cell; rows with no pay are left out", () => {
  const tsv = [
    "url\tok\tyoe\tdegree\tclearance\tsector\tcomp_low\tcomp_high\tremote",
    "https://a.example/1\t1\t5\topen\tnone\t\t150000\t175000\t",
    "https://a.example/2\t1\t\t\t\t\t165000\t165000\t",
    "https://a.example/3\t1\t\t\t\t\t\t\t",
    "https://a.example/4\t0\t\t\t\t\tnull\tnull\t",
    "",
  ].join("\n");
  const pay = parseJdFactsPay(tsv);
  assert.equal(pay.get("https://a.example/1"), "150000-175000 USD");
  assert.equal(pay.get("https://a.example/2"), "165000 USD");
  assert.equal(pay.has("https://a.example/3"), false);
  assert.equal(pay.has("https://a.example/4"), false);
  assert.equal(parseJdFactsPay("url\tok\n").size, 0, "a file without the pay columns gives nothing");
});
