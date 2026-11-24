// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { safeEncodeURIComponent } from './_safe-url.mjs';

// Apple provider — jobs.apple.com's own search API. Plain fetch works; the
// earlier "needs Playwright" verdict came from calling the dead
// /api/role/search path without a token. Two steps (verified 2026-09-24):
//
//   GET  /api/v1/CSRFToken  → `x-apple-csrf-token` header + session cookies
//   POST /api/v1/search     {query, filters:{locations:[…]}, page, locale, sort, format}
//     → {res:{totalRecords, searchResults:[{id, postingTitle,
//        transformedPostingTitle, postDateInGMT, locations:[{name,…}]}]}}
//
// 20 results per page, `page` is 1-based. Location ids are Apple's own
// ("postLocation-SDO" = San Diego); configure with an `apple:` block:
//
//   - name: Apple
//     provider: apple
//     apple:
//       locations: [postLocation-SDO]

const ORIGIN = 'https://jobs.apple.com';
const PAGE_SIZE = 20; // fixed by the API
const MAX_PAGES = 60; // 1,200 postings; San Diego alone was ~430 at wiring time

// The posting never says what PIPE means, so the note claims no more than the
// label (upstream #6196). A hint on the pipeline entry; nothing is filtered on it.
const PIPE_NOTE = 'Apple labels this posting PIPE: it may be a talent pipeline, not a specific opening';

// Apple gives a city as a bare name with countryName beside it; a location filter
// that lists countries only sees this string (upstream #6452). Level-1 entries are
// the country already. Non-string fields pass through unjoined.
/** @param {any} l */
function placeOf(l) {
  const name = l?.name;
  const country = l?.countryName;
  if (typeof name !== 'string' || typeof country !== 'string') return name;
  return name && country && l.level !== 1 && !name.includes(country) ? `${name}, ${country}` : name;
}

/** @param {import('./_types.js').PortalEntry & {apple?: {locations?: string[]}}} entry */
function locationsOf(entry) {
  const locs = entry.apple?.locations;
  return Array.isArray(locs) && locs.length ? locs.map(String) : ['postLocation-SDO'];
}

/** @type {Provider} */
export default {
  id: 'apple',

  detect(entry) {
    const url = entry.api || entry.careers_url || '';
    try {
      if (new URL(url).host.toLowerCase() === 'jobs.apple.com') return { url };
    } catch { /* not an absolute URL */ }
    return null;
  },

  async fetch(entry, ctx) {
    const tokenRes = await ctx.fetchResponse(`${ORIGIN}/api/v1/CSRFToken`, { redirect: 'error' });
    const token = tokenRes.headers.get('x-apple-csrf-token');
    if (!token) throw new Error('apple: CSRFToken response carried no x-apple-csrf-token header');
    const cookie = (typeof tokenRes.headers.getSetCookie === 'function' ? tokenRes.headers.getSetCookie() : [])
      .map((c) => c.split(';')[0]).join('; ');

    const locations = locationsOf(entry);
    const ctxCap = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0 ? ctx.maxPages : Infinity;
    const jobs = [];
    const seen = new Set();
    for (let page = 1; page <= Math.min(MAX_PAGES, ctxCap); page++) {
      const json = /** @type {any} */ (await ctx.fetchJson(`${ORIGIN}/api/v1/search`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'x-apple-csrf-token': token,
          cookie,
          Origin: ORIGIN,
          Referer: `${ORIGIN}/en-us/search`,
        },
        // `format` looks cosmetic but is required — without it the API answers
        // 200 with totalRecords 0.
        body: JSON.stringify({
          query: '', filters: { locations }, page, locale: 'en-us', sort: 'newest',
          format: { longDate: 'MMMM D, YYYY', mediumDate: 'MMM D, YYYY' },
        }),
      }));
      const results = Array.isArray(json?.res?.searchResults) ? json.res.searchResults : [];
      let fresh = 0;
      for (const r of results) {
        if (!r?.id || seen.has(r.id)) continue;
        seen.add(r.id);
        fresh++;
        // Pipeline roles carry id "PIPE-<n>", which 301s to /details/<n>; strip the prefix.
        const detailId = safeEncodeURIComponent(String(r.id).replace(/^(PIPE|REQ)-/, ''));
        if (detailId === null) continue;
        const posted = Date.parse(r.postDateInGMT);
        jobs.push({
          title: String(r.postingTitle || '').trim(),
          url: `${ORIGIN}/en-us/details/${detailId}/${r.transformedPostingTitle || 'job'}`,
          company: entry.name,
          location: [...new Set((r.locations || []).map(placeOf).filter(Boolean))].join('; '),
          postedAt: Number.isNaN(posted) ? undefined : posted,
          ...(r.type === 'PIPE' || /^PIPE-/.test(String(r.id)) ? { note: PIPE_NOTE } : {}),
        });
      }
      if (fresh === 0 || results.length < PAGE_SIZE) break;
    }
    return jobs;
  },
};
