import { test } from "node:test";
import assert from "node:assert/strict";

const { visibleNavItems } = await import("../../src/lib/nav-items.ts");

test("stashed pages leave the nav but stay in the palette list; follow-ups still follows its flag", () => {
  const nav = visibleNavItems(true).map((i) => i.href);
  assert.ok(nav.includes("/pipeline") && nav.includes("/review"));
  assert.ok(!nav.includes("/explore") && !nav.includes("/analytics"));
  assert.ok(visibleNavItems(true, true).some((i) => i.href === "/explore"));
  assert.ok(!visibleNavItems(false).some((i) => i.href === "/followups"));
  assert.ok(!visibleNavItems(false, true).some((i) => i.href === "/followups"));
});
