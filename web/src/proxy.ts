import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import {
  checkRequest,
  parseAllowedHosts,
  parseAllowedOrigins,
  parseTailnetUsers,
} from "@/lib/origin-guard.mjs";
import { careerOpsRoot } from "@/lib/career-ops";
import { dataRootGate, refusalPage } from "@/lib/data-root-gate.mjs";

// Single choke point over everything the dashboard serves. Every request is
// gated on the same-origin + loopback guard before it can reach a route handler
// (which may spawn a child process or write the user's files) or a page (which
// renders the user's CV, pipeline and reports). See origin-guard.mjs for the
// two-layer rationale (F1 drive-by CSRF, F2 LAN reachability).
//
// Opt in to extra hosts (e.g. a trusted LAN box) with a comma/space separated
// CAREER_OPS_WEB_ALLOWED_HOSTS; unset means loopback only. Hosts a local
// reverse proxy forwards (CAREER_OPS_PROXY_HOSTS, which server.mjs fills with
// the tailnet name) pass the same Host filter without touching the bind.
// A request through Tailscale Serve also needs its Tailscale-User-Login listed
// in CAREER_OPS_TAILNET_USERS; unset refuses every one. Of those, only a login
// in CAREER_OPS_TAILNET_OWNERS may send anything but GET, HEAD or OPTIONS.
//
// Opt in to extra *origins* the same way with CAREER_OPS_ALLOWED_ORIGINS;
// unset means none, which is the default and leaves the guard as strict as it
// was. It is what a local companion client needs: a browser extension calls
// from a chrome-extension:// origin, which Fetch Metadata always reports as
// "cross-site", so every one of its requests is refused otherwise.
export function proxy(req: NextRequest) {
  const decision = checkRequest({
    secFetchSite: req.headers.get("sec-fetch-site"),
    origin: req.headers.get("origin"),
    host: req.headers.get("host"),
    allowedHosts: parseAllowedHosts(
      process.env.CAREER_OPS_WEB_ALLOWED_HOSTS,
      process.env.CAREER_OPS_PROXY_HOSTS,
    ),
    allowedOrigins: parseAllowedOrigins(process.env.CAREER_OPS_ALLOWED_ORIGINS),
    forwardedFor: req.headers.get("x-forwarded-for"),
    funnelRequest: req.headers.get("tailscale-funnel-request"),
    tailnetUser: req.headers.get("tailscale-user-login"),
    tailnetUsers: parseTailnetUsers(process.env.CAREER_OPS_TAILNET_USERS),
    tailnetOwners: parseTailnetUsers(process.env.CAREER_OPS_TAILNET_OWNERS),
    method: req.method,
  });
  if (!decision.ok) {
    return NextResponse.json({ error: decision.reason }, { status: decision.status });
  }
  // After the origin guard, never before it: the refusal names a folder on the
  // user's disk, which a caller the guard refuses has no business reading.
  const refused = dataRootGate(req.nextUrl.pathname, careerOpsRoot);
  if (refused?.api) {
    // The status and body /api/run already sent for this case.
    return NextResponse.json({ error: refused.message }, { status: 400 });
  }
  if (refused) {
    // The page itself, not a rewrite to one: see refusalPage() for why.
    return new NextResponse(refusalPage(refused.message), {
      status: 400,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  return NextResponse.next();
}

// Everything except build assets. Scoping this to /api left every page route
// ungated, which loopback does not cover: a page that re-resolves its own domain
// to 127.0.0.1 (DNS rebinding) fetches /pipeline same-origin from the user's own
// browser, and force-dynamic pages read the tracker off disk on each request.
// The Host header carries the attacker's domain there, so the guard refuses it —
// but only if it runs. Build assets stay out: they are the same for every user,
// carry nothing of theirs, and a caller who cannot read a page has no use for
// the chunk that renders it.
export const config = { matcher: "/((?!_next/static|_next/image|favicon.ico).*)" };
