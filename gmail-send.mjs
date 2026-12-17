#!/usr/bin/env node
/**
 * gmail-send.mjs — send one message through the Gmail REST API.
 *
 * The transport, and only the transport. It composes nothing and decides
 * nothing: `notify-email.mjs` builds the MIME, this hands it to Google.
 *
 * WHY NOT SMTP
 * plugins/gmail already carries an OAuth desktop client and a refresh-token
 * flow, and its manifest already allows oauth2.googleapis.com and
 * gmail.googleapis.com. Sending over the same API reuses that setup and needs
 * no app password, no new dependency, and no second kind of credential.
 *
 * SCOPE
 * The ingest plugin's token is read-only, so it cannot send. Sending needs a
 * token minted with `gmail.send`, kept in its own variable
 * (GMAIL_SEND_REFRESH_TOKEN) so that ingest stays least-privilege and either
 * token can be revoked without touching the other.
 *
 * The consent screen must be published to Production. Left in Testing, Google
 * expires refresh tokens after 7 days and the scheduled alert dies silently
 * after one week — the single most common way this integration breaks.
 */
import { setTimeout as delay } from 'node:timers/promises';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

export class GmailSendError extends Error {}

const BACKOFF_MS = [2_000, 10_000, 30_000];
// Failures where the request never reached Google. A timeout or a dropped
// connection is not here: the message may already be on its way, and repeating
// it would mail the same alert twice.
const NOT_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** POST, repeated on a 429, a 5xx or a connection that never opened. The alert runs 12 hours apart, so one blip must not cost a run. */
async function post(url, init, { fetchFn, sleep }) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt === BACKOFF_MS.length;
    try {
      const res = await fetchFn(url, { method: 'POST', ...init, signal: AbortSignal.timeout(30_000) });
      if (last || !(res.status === 429 || res.status >= 500)) return res;
    } catch (err) {
      if (last || !NOT_SENT.has(err?.cause?.code)) throw err;
    }
    await sleep(BACKOFF_MS[attempt]);
  }
}

/** Read send credentials from the environment, falling back to the ingest client. */
export function credentialsFrom(env = process.env) {
  const missing = [];
  const clientId = env.GMAIL_CLIENT_ID;
  const clientSecret = env.GMAIL_CLIENT_SECRET;
  // The send token is deliberately its own variable. Falling back to the
  // ingest token is allowed but will fail at the API with a scope error, which
  // is a clearer failure than pretending the credential is absent.
  const refreshToken = env.GMAIL_SEND_REFRESH_TOKEN || env.GMAIL_REFRESH_TOKEN;
  if (!clientId) missing.push('GMAIL_CLIENT_ID');
  if (!clientSecret) missing.push('GMAIL_CLIENT_SECRET');
  if (!refreshToken) missing.push('GMAIL_SEND_REFRESH_TOKEN');
  return { clientId, clientSecret, refreshToken, missing };
}

export async function accessTokenFor({ clientId, clientSecret, refreshToken }, fetchFn, sleep = delay) {
  const res = await post(TOKEN_URL, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  }, { fetchFn, sleep });
  const text = await res.text();
  if (!res.ok) {
    // Never echo the body wholesale — a failed token exchange can quote back
    // the credential it was given.
    const code = (() => { try { return JSON.parse(text).error || 'unknown'; } catch { return 'unknown'; } })();
    throw new GmailSendError(`token refresh failed: ${res.status} (${code})`);
  }
  const data = JSON.parse(text);
  if (!data.access_token) throw new GmailSendError('token refresh returned no access_token');
  return data.access_token;
}

/**
 * Send a base64url-encoded RFC 5322 message. Resolves with the Gmail message
 * id; throws on anything that is not a 2xx, so the caller can leave its state
 * file untouched and re-alert on the next run.
 */
export async function sendRaw(raw, { env = process.env, fetchFn = globalThis.fetch, sleep = delay } = {}) {
  const creds = credentialsFrom(env);
  if (creds.missing.length) {
    throw new GmailSendError(`missing credentials: ${creds.missing.join(', ')}`);
  }
  const token = await accessTokenFor(creds, fetchFn, sleep);
  const res = await post(SEND_URL, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw }),
  }, { fetchFn, sleep });
  const text = await res.text();
  if (!res.ok) {
    const reason = (() => {
      try { return JSON.parse(text).error?.message || `${res.status}`; } catch { return `${res.status}`; }
    })();
    throw new GmailSendError(`send failed: ${res.status} — ${String(reason).slice(0, 200)}`);
  }
  try { return JSON.parse(text).id || null; } catch { return null; }
}
