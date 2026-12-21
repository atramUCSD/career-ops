/**
 * data/jd-cache: one text file per posting URL, holding the description that
 * was read for it. enrich-jd.mjs fills it from the network, scan.mjs from the
 * descriptions a board's list already carried.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { writeFileAtomic } from '../tracker-utils.mjs';

export const JD_CACHE = join(getCareerOpsRoot(), 'data/jd-cache');
export const jdCacheFile = (url, dir = JD_CACHE) => join(dir, `${createHash('sha1').update(url).digest('hex')}.txt`);

/** The description already read for a posting, or '' when there is none. */
export function cachedJd(url) {
  const file = jdCacheFile(url);
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
}

// A cached file stops enrich-jd fetching the posting, so a search feed's
// excerpt must not become one: Adzuna sends about 500 characters ending in "…".
const MIN_FULL_JD = 1000;
const CUT_OFF = /(?:…|\.\.\.)\s*$/;

/**
 * Cache the full descriptions these offers carry. A file already there stays:
 * it is what enrich-jd read from the posting itself.
 * @param {{url?: string, description?: string}[]} offers
 * @returns {number} how many were written
 */
export function seedJdCache(offers, dir = JD_CACHE) {
  let seeded = 0;
  for (const { url, description } of offers) {
    const text = typeof description === 'string' ? description.trim() : '';
    if (!/^https?:/.test(url || '') || text.length < MIN_FULL_JD || CUT_OFF.test(text)) continue;
    const file = jdCacheFile(url, dir);
    if (existsSync(file)) continue;
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(file, text);
    seeded++;
  }
  return seeded;
}
