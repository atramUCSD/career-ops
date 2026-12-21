// @ts-check
// Same-origin / loopback guard for the local dashboard's API surface.
//
// The dashboard is local-first: its /api routes spawn child processes and read
// and write the user's files. A route that answers an unauthenticated request
// is therefore a remote-code-execution primitive, reachable two ways:
//
//   F1 — drive-by: any web page the user visits can POST to
//        http://localhost:3000/api/... in the background (classic CSRF).
//   F2 — LAN: a server bound to every interface answers anyone on the same
//        network directly — no browser, no user, no page visit involved.
//
// F1 covers more than the API. A page that re-resolves its own domain to
// 127.0.0.1 (DNS rebinding) reaches the dashboard from the user's own browser as
// same-origin, so the page routes — which render the CV, pipeline and reports —
// are as sensitive as /api and are gated too; see src/proxy.ts's matcher. A
// loopback bind does not close that, because the browser making the request is
// already on the machine. What closes it is the Host filter below: the rebound
// request still carries the attacker's domain in Host.
//
// This module is the pure decision logic behind `src/proxy.ts` (Next 16's
// name for what used to be middleware.ts). It is kept free of node/next
// imports so it runs on the edge runtime and is unit testable in isolation.
//
//   Origin layer (F1): trust Sec-Fetch-Site when the browser sends it, fall
//     back to comparing Origin against Host for older/non-browser clients.
//     An opt-in allowlist of extra origins (CAREER_OPS_ALLOWED_ORIGINS, empty
//     by default) passes this layer regardless of Sec-Fetch-Site: the browser
//     sets Origin itself and a page cannot forge it, so naming an origin is as
//     sound a signal as same-origin is. That is what a local companion client
//     needs — a browser extension speaks from a chrome-extension:// origin,
//     which is always "cross-site" to Fetch Metadata and so blocked outright.
//   Host filter: answer only for loopback OR a host that was opted in via
//     CAREER_OPS_WEB_ALLOWED_HOSTS or CAREER_OPS_PROXY_HOSTS. Note the loopback
//     half is unconditional and is NOT derived from either variable.
//     CAREER_OPS_PROXY_HOSTS names hosts a reverse proxy on this machine
//     (Tailscale Serve) forwards to the loopback socket with their own name in
//     Host. It reaches this filter only, never the bind: the proxy connects over
//     loopback, so widening the socket for it would expose the port for nothing.
//
// Tailnet identity: Tailscale Serve connects to the same loopback socket every
// local client uses, so neither the bind nor the Host filter can tell a tailnet
// peer from this machine, and without more every device that can reach the
// Serve name gets the whole dashboard. A request that came through Serve
// (fromTailscale) therefore passes only when its Tailscale-User-Login is listed
// in CAREER_OPS_TAILNET_USERS. An empty list refuses them all, so that one
// variable is the opt-in. The header can be trusted because Serve deletes
// client copies and sets it from WhoIs on the peer's address
// (ipn/ipnlocal/serve.go addTailscaleIdentityHeaders). Tagged devices and Funnel
// get no login and are refused. Host alone cannot mark a Serve request: over
// TLS, Serve chooses its handler by SNI and forwards the client's Host
// unchanged, so a peer can send `Host: localhost`. The two headers Serve always
// writes itself close that: X-Forwarded-For is the peer's address (Rewrite
// drops the client's), and Funnel requests carry Tailscale-Funnel-Request. All
// of this holds only while the socket is loopback. A peer that connects to a
// widened bind directly forges every header, and so it adds nothing to the F2
// exposure below.
//
// Nothing here closes F2, and nothing here can: Host is chosen by the client,
// so a direct LAN request spelling `Host: localhost` satisfies the filter above.
// Only the interface the server listens on decides who can open the connection
// at all — see bind-host.mjs, which reads the same env value through the same
// parseAllowedHosts so the two cannot disagree about what is exposed. The
// division is by attacker, not by route: the bind answers callers who connect
// directly, this module answers callers who arrive through a browser the user
// already trusts.

/**
 * Canonicalize a bare IPv6 literal to RFC 5952 compressed lowercase form.
 * @param {string} raw
 * @returns {string}
 */
function canonicalizeHostLiteral(raw) {
  if (!raw || !raw.includes(":")) return raw;
  try {
    const parsed = new URL(`http://[${raw}]`).hostname;
    // Only a bare literal may be canonicalized. The parser answers with a
    // bracketed host just when the whole input was one: given
    // "::1]@nas.local/" it reads the prefix as credentials and hands back
    // "nas.local", a host this guard would then trust as if it had been
    // validated. Anything else comes back exactly as written, so it fails the
    // host check it was always meant to fail.
    if (!parsed.startsWith("[") || !parsed.endsWith("]")) return raw;
    return parsed.slice(1, -1);
  } catch {
    return raw;
  }
}

/**
 * Lowercase a Host/authority, drop the port, unwrap and canonicalize an IPv6
 * literal.
 *
 * @param {string | null | undefined} hostHeader
 * @returns {string}
 */
export function normalizeHost(hostHeader) {
  if (!hostHeader) return "";
  const host = String(hostHeader).trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) return canonicalizeHostLiteral(host.slice(1));
    // Only a port may follow the bracket. "[::1]@nas.local" is not a host, and
    // reading the literal out of it would answer loopback for a value that was
    // never one.
    const rest = host.slice(end + 1);
    if (rest && !/^:\d*$/.test(rest)) return host;
    return canonicalizeHostLiteral(host.slice(1, end));
  }
  // A single colon is host:port; two or more is a bare IPv6 literal (no port).
  const colon = host.indexOf(":");
  if (colon === -1) return host;
  if (host.indexOf(":", colon + 1) !== -1) return canonicalizeHostLiteral(host);
  return host.slice(0, colon);
}

/**
 * True for localhost, the whole 127.0.0.0/8 range, and the IPv6 loopback.
 *
 * @param {string | null | undefined} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  const h = normalizeHost(host);
  if (h === "localhost" || h === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * An origin in the one spelling the allowlist compares on.
 *
 * Lowercased, stripped of trailing slashes, and — for http(s) — of a port that
 * is the scheme's default. The browser never sends one: a page served from
 * http://localhost:80 sets `Origin: http://localhost`. Comparing raw strings
 * therefore rejected an allowlist entry that spelled the port out, which is a
 * spelling someone writing the entry by hand has every reason to choose.
 *
 * Anything the URL parser refuses falls back to the plain string form, so an
 * unparseable entry still matches itself rather than vanishing from the list.
 *
 * @param {string | null | undefined} origin
 * @returns {string}
 */
export function normalizeOrigin(origin) {
  if (!origin) return "";
  const plain = String(origin).trim().replace(/\/+$/, "").toLowerCase();
  if (!plain) return "";
  let url;
  try {
    url = new URL(plain);
  } catch {
    return plain;
  }
  // url.host drops a port that is the scheme's default, which is the whole
  // point here; scheme and host are also all an origin is, so a stray path or
  // query in a hand-written entry cannot smuggle itself into the comparison.
  return url.host ? `${url.protocol}//${url.host}` : plain;
}

/**
 * Parse the origin allowlist ("chrome-extension://abc, http://localhost:3000")
 * into a Set. Unset or blank means an empty Set: no extra origin is trusted
 * unless the user names it, so the guard's default behaviour is unchanged.
 *
 * @param {string | undefined} envValue
 * @returns {Set<string>}
 */
export function parseAllowedOrigins(envValue) {
  const out = new Set();
  if (!envValue) return out;
  for (const token of String(envValue).split(/[\s,]+/)) {
    const o = normalizeOrigin(token);
    if (o) out.add(o);
  }
  return out;
}

/**
 * Parse opt-in env values ("host1, host2:port host3") into one Set of hosts.
 * Takes several so the Host filter can union CAREER_OPS_WEB_ALLOWED_HOSTS with
 * CAREER_OPS_PROXY_HOSTS while bind-host.mjs passes only the first.
 *
 * @param {...(string | undefined)} envValues
 * @returns {Set<string>}
 */
export function parseAllowedHosts(...envValues) {
  const out = new Set();
  for (const envValue of envValues) {
    if (!envValue) continue;
    for (const token of String(envValue).split(/[\s,]+/)) {
      const h = normalizeHost(token);
      if (h) out.add(h);
    }
  }
  return out;
}

/**
 * Parse CAREER_OPS_TAILNET_USERS ("me@github, friend@example.com") into a Set
 * of lowercased logins. Unset or blank means an empty Set, which refuses every
 * request through Tailscale. A non-ASCII login arrives RFC 2047 Q-encoded and is
 * not decoded here, so list it in its encoded form.
 *
 * @param {string | undefined} envValue
 * @returns {Set<string>}
 */
export function parseTailnetUsers(envValue) {
  const out = new Set();
  if (!envValue) return out;
  for (const token of String(envValue).split(/[\s,]+/)) {
    if (token) out.add(token.toLowerCase());
  }
  return out;
}

/**
 * 100.64.0.0/10 or fd7a:115c:a1e0::/48, Tailscale's address ranges.
 *
 * @param {string} addr
 * @returns {boolean}
 */
function isTailscaleAddress(addr) {
  const a = addr.trim().toLowerCase().replace(/^::ffff:/, "");
  const v4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) return Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
  return a.startsWith("fd7a:115c:a1e0:");
}

/**
 * True when Tailscale Serve or Funnel forwarded this request. See the header
 * for why Host alone is not enough.
 *
 * @param {object} req
 * @param {string|null} req.host
 * @param {string|null} [req.forwardedFor]   X-Forwarded-For
 * @param {string|null} [req.funnelRequest]  Tailscale-Funnel-Request
 * @returns {boolean}
 */
export function fromTailscale({ host, forwardedFor, funnelRequest }) {
  if (/\.ts\.net\.?$/.test(normalizeHost(host))) return true;
  if (funnelRequest) return true;
  // ponytail: a non-Tailscale reverse proxy that forwards a CGNAT (100.64/10)
  // client is treated as Tailscale too, and refused without a listed login.
  return String(forwardedFor ?? "").split(",").some(isTailscaleAddress);
}

// What a viewer may send. A form post, a server action and every route that
// writes or spawns use another method.
const VIEW_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** @param {string} reason */
function block(reason) {
  return { ok: false, status: 403, reason };
}

/**
 * Decide whether an /api request may proceed.
 * @param {object} req
 * @param {string|null} req.secFetchSite  Sec-Fetch-Site header, if any
 * @param {string|null} req.origin        Origin header, if any
 * @param {string|null} req.host          Host header
 * @param {Set<string>} req.allowedHosts  extra non-loopback hosts opted in
 * @param {Set<string>} [req.allowedOrigins] extra origins allowed to call the API
 * @param {string|null} [req.forwardedFor]   X-Forwarded-For header, if any
 * @param {string|null} [req.funnelRequest]  Tailscale-Funnel-Request header, if any
 * @param {string|null} [req.tailnetUser]    Tailscale-User-Login header, if any
 * @param {Set<string>} [req.tailnetUsers]   logins allowed through Tailscale
 * @param {Set<string>} [req.tailnetOwners]  of those, the logins that may change anything
 * @param {string} [req.method]              the request method; the proxy always passes it
 * @returns {{ok: true} | {ok: false, status: number, reason: string}}
 */
export function checkRequest({
  secFetchSite,
  origin,
  host,
  allowedHosts,
  allowedOrigins,
  forwardedFor,
  funnelRequest,
  tailnetUser,
  tailnetUsers,
  tailnetOwners,
  method = "GET",
}) {
  // Host filter (see header — NOT the LAN control): loopback, or an opted-in
  // host. A direct client picks its own Host, so this cannot be what closes F2.
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) return block("missing Host header");
  const hostAllowed = isLoopbackHost(normalizedHost) || (allowedHosts && allowedHosts.has(normalizedHost));
  if (!hostAllowed) {
    return block(
      "this host is not allowed; the dashboard serves loopback only unless CAREER_OPS_WEB_ALLOWED_HOSTS or CAREER_OPS_PROXY_HOSTS opts it in",
    );
  }

  // Tailnet identity (see header): after the Host filter, so a login never
  // admits a host nobody opted in, and before the origin layer, so an
  // allowlisted origin cannot skip it.
  if (fromTailscale({ host, forwardedFor, funnelRequest })) {
    if (!tailnetUsers || tailnetUsers.size === 0) {
      return block(
        "tailnet access is off: set CAREER_OPS_TAILNET_USERS to the Tailscale logins allowed to use the dashboard",
      );
    }
    const login = String(tailnetUser ?? "").trim().toLowerCase();
    if (!tailnetUsers.has(login)) {
      return block(
        `Tailscale login ${login || "(none: tagged device or Funnel)"} is not in CAREER_OPS_TAILNET_USERS`,
      );
    }
    // Owner and viewer (threat model, 2026-12-21): any listed login may look,
    // and only one in CAREER_OPS_TAILNET_OWNERS may approve, run or write.
    // Unset, nobody through Serve can; this machine's own browser always can.
    if (!VIEW_METHODS.has(String(method).toUpperCase()) && !tailnetOwners?.has(login)) {
      return block(`Tailscale login ${login} can view the dashboard but not change it: only logins in CAREER_OPS_TAILNET_OWNERS can`);
    }
  }

  // Origin layer (F1), allowlist: an explicitly named origin passes before
  // Fetch Metadata is consulted, because a legitimate non-page client is
  // always "cross-site" to the browser. "null" is an opaque origin (sandboxed
  // iframe, data: URL), never a real client, so it can never be allowlisted.
  if (origin != null && origin !== "null" && allowedOrigins && allowedOrigins.size > 0) {
    if (allowedOrigins.has(normalizeOrigin(origin))) return { ok: true };
  }

  // Origin layer (F1), primary: the Fetch Metadata signal, when present.
  //   same-origin — the app's own fetch()          → allow
  //   none         — a direct navigation/bookmark   → allow (not attacker-forgeable)
  //   same-site / cross-site — another origin        → block
  if (secFetchSite) {
    if (secFetchSite === "same-origin" || secFetchSite === "none") return { ok: true };
    return block(`cross-origin request refused (Sec-Fetch-Site: ${secFetchSite})`);
  }

  // Origin layer, fallback: no Fetch Metadata (old browser / non-browser).
  // If an Origin is present it must match Host; absent Origin (curl, server
  // fetch) cannot be a browser CSRF, so allow it.
  if (origin == null) return { ok: true };
  let originHost;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return block("invalid Origin header"); // includes the opaque "null" origin
  }
  if (originHost !== String(host).trim().toLowerCase()) {
    return block("cross-origin request refused (Origin does not match Host)");
  }
  return { ok: true };
}
