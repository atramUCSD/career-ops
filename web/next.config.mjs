// Next sends anonymous usage telemetry unless this is set, and career-ops
// promises none. server.mjs sets it for dev and start; this covers `next build`,
// which npm runs directly and which loads this file before it records anything.
process.env.NEXT_TELEMETRY_DISABLED = "1";

import { parseAllowedHosts } from "./src/lib/origin-guard.mjs";

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Disable automatic AGENTS.md generation on next dev which triggers HMR file-watcher reload loops
  agentRules: false,
  // PDF.js resolves its local worker relative to its own package in Node.
  serverExternalPackages: ["pdfjs-dist"],
  // Two lockfiles exist on purpose (repo root + web/), so Next would infer the
  // repo root as the workspace root. On Windows that misinference can send
  // Turbopack's postcss workers into an unbounded respawn loop that exhausts
  // all RAM (vercel/next.js#92978) — pin the root to this app.
  turbopack: { root: import.meta.dirname },
  // Next 16.4 defaults agentUpgrade to "security": under a detected coding agent
  // (the runner, Claude sessions) `next build`/`next start` exit 1 on first run
  // to show an upgrade notice, which left the logon-started dashboard down.
  experimental: { agentUpgrade: false },
  // `next dev` refuses HMR and dev chunks to any Origin but localhost, so a
  // page opened through Tailscale Serve or a LAN name would load without them.
  // Production ignores this.
  allowedDevOrigins: [
    ...parseAllowedHosts(process.env.CAREER_OPS_WEB_ALLOWED_HOSTS, process.env.CAREER_OPS_PROXY_HOSTS),
  ],
  // Allow a throwaway build dir (e.g. BUILD_DIST=.next-prod) so a production
  // `next build` can run without clobbering a live `next dev` .next.
  ...(process.env.BUILD_DIST ? { distDir: process.env.BUILD_DIST } : {}),
};

export default nextConfig;
