import { test } from "node:test";
import assert from "node:assert/strict";
import { ago, freshness } from "../../src/lib/home/freshness.mjs";

const now = new Date("2026-12-05T12:00:00Z");
const hoursAgo = (h) => new Date(now.getTime() - h * 3_600_000).toISOString();

test("ago buckets minutes, hours, days", () => {
  assert.equal(ago(hoursAgo(0), now), "just now");
  assert.equal(ago(hoursAgo(0.5), now), "30m ago");
  assert.equal(ago(hoursAgo(5), now), "5h ago");
  assert.equal(ago(hoursAgo(72), now), "3d ago");
  assert.equal(ago("garbage", now), null);
});

test("scan tone follows the twice-daily cadence", () => {
  const scan = (h, status = "completed") => freshness({ scan: { at: hoursAgo(h), status }, cloud: null }, now)[0];
  assert.equal(scan(3).tone, "ok");
  assert.equal(scan(20).tone, "warn");
  assert.equal(scan(60).tone, "danger");
  // A recent but failed run is not healthy.
  assert.deepEqual([scan(1, "failed").tone, scan(1, "failed").label], ["warn", "Scan failed"]);
});

test("missing scan says never; missing cloud stamp is omitted", () => {
  const items = freshness({ scan: null, cloud: null }, now);
  assert.deepEqual(items.map((i) => [i.key, i.when, i.tone]), [["scan", "never", "danger"]]);
});

test("cloud push goes stale after an hour, red after a day", () => {
  const cloud = (h) => freshness({ scan: null, cloud: { at: hoursAgo(h) } }, now)[1];
  assert.equal(cloud(0.2).tone, "ok");
  assert.equal(cloud(5).tone, "warn");
  assert.equal(cloud(30).tone, "danger");
});
