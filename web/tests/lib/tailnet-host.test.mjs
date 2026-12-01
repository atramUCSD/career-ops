import { test } from "node:test";
import assert from "node:assert/strict";
import { tailnetHost } from "../../src/lib/tailnet-host.mjs";

const fake = (r) => () => r;
const status = (o) => fake({ status: 0, stdout: JSON.stringify(o) });

test("returns Self.DNSName lowercased without the root dot while Running", () => {
  const run = status({ BackendState: "Running", Self: { DNSName: "PC.tail1234.ts.net." } });
  assert.equal(tailnetHost(run), "pc.tail1234.ts.net");
});

test("returns empty when the backend is not Running", () => {
  for (const BackendState of ["NeedsLogin", "Stopped", "Starting"]) {
    const run = status({ BackendState, Self: { DNSName: "pc.tail1234.ts.net." } });
    assert.equal(tailnetHost(run), "", BackendState);
  }
});

test("returns empty when tailscale is missing, fails, times out or prints junk", () => {
  assert.equal(tailnetHost(fake({ status: null, error: Object.assign(new Error("x"), { code: "ENOENT" }) })), "");
  assert.equal(tailnetHost(fake({ status: 1, stdout: "" })), "");
  assert.equal(tailnetHost(fake({ status: null, error: Object.assign(new Error("x"), { code: "ETIMEDOUT" }) })), "");
  assert.equal(tailnetHost(fake({ status: 0, stdout: "not json" })), "");
  assert.equal(tailnetHost(status({ BackendState: "Running" })), "");
});
