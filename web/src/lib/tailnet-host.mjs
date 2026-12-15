// tailnet-host.mjs — this machine's MagicDNS name, for Tailscale Serve.
//
// `tailscale serve --bg 3000` terminates HTTPS on <machine>.<tailnet>.ts.net and
// proxies to 127.0.0.1:3000 with the original Host intact
// (ipn/ipnlocal/serve.go: `r.Out.Host = r.In.Host`). The loopback bind already
// admits the proxy's connection; only the Host filter in origin-guard.mjs would
// refuse it. server.mjs puts this name in CAREER_OPS_PROXY_HOSTS so the filter
// accepts it with no change to the bind. That admits the name, not the caller:
// origin-guard.mjs still refuses any Serve request whose Tailscale-User-Login is
// not in CAREER_OPS_TAILNET_USERS, so with that unset detection grants nothing.
//
// Read at startup rather than configured, because the name changes when the
// machine is renamed or moves tailnet, and a stale configured name fails as a
// bare 403 on the phone with nothing pointing at the cause.

import { spawnSync } from "node:child_process";

/**
 * @param {(cmd: string, args: string[], opts: object) => {status: number|null, stdout?: string, error?: Error}} [run]
 * @returns {string} the lowercased name without its trailing root dot, or "" when
 *   Tailscale is absent, stopped, logged out or slow to answer
 */
export function tailnetHost(run = spawnSync) {
  const r = run("tailscale", ["status", "--json"], {
    encoding: "utf-8",
    timeout: 3000,
    windowsHide: true,
  });
  if (r.error || r.status !== 0 || !r.stdout) return "";
  try {
    const status = JSON.parse(r.stdout);
    // NeedsLogin and Stopped still report the last DNSName; Serve answers only
    // while Running, so a stale name would be granted for nothing.
    if (status.BackendState !== "Running") return "";
    return String(status.Self?.DNSName ?? "").toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}
