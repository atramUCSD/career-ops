// lib/linkedin-age.mjs — how old a LinkedIn posting is, read from its id.
//
// LinkedIn hands out job ids in order, and the date on a guest card is the day
// of the last repost. So a two-year-old req shows as "today", and only its id
// says otherwise.
//
// The fit runs on the newest id first seen each day, not on every pair: a scan
// also meets old ids for the first time, and those rows say nothing about how
// far the counter had moved that day. A day whose newest id is behind an earlier
// day's saw only reposts and is left out for the same reason.
import { linkedInPathJobId } from './linkedin-url.mjs';
import { forEachScanHistoryLine, scanHistoryCell } from './scan-history-columns.mjs';
import { localToday } from './local-today.mjs';

export const LINKEDIN_STALE_DAYS = 45;

const MIN_PAIRS = 20;
// Measured on 9,901 ids, 2026-08-29 to 2026-12-20: 4,460.2M to 4,504.5M.
const FALLBACK_IDS_PER_DAY = 390_000;
const FALLBACK_ANCHOR = { id: 4_504_500_000, day: '2026-12-20' };

/** The numeric id in a LinkedIn posting URL, or null. */
export function linkedinIdOf(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!/(?:^|\.)linkedin\.com$/.test(url.hostname)) return null;
  return Number(linkedInPathJobId(url)) || null;
}

const dayNumber = day => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

/** The newest id per day, for the days that moved the counter forward. */
function frontier(pairs) {
  const newest = new Map();
  for (const { id, day } of pairs) if (!(newest.get(day) >= id)) newest.set(day, id);
  let top = 0;
  return [...newest].sort(([a], [b]) => (a < b ? -1 : 1))
    .filter(([, id]) => id > top && (top = id))
    .map(([day, id]) => ({ id, x: dayNumber(day) }));
}

/**
 * Fit posting day against id.
 *
 * @param {Array<{url: string, day: string}>} sightings - Posting URLs with the
 *   YYYY-MM-DD each was first seen. Anything not on LinkedIn is ignored.
 * @param {string} [today] - YYYY-MM-DD the ages are counted to.
 * @returns {(url: string) => number|null} Whole days since the posting's id was
 *   issued, or null when the URL carries no LinkedIn id.
 */
export function fitLinkedinAge(sightings, today = localToday()) {
  const pairs = [];
  for (const { url, day } of sightings) {
    const id = linkedinIdOf(url);
    if (id && /^\d{4}-\d\d-\d\d$/.test(day)) pairs.push({ id, day });
  }
  const points = frontier(pairs);
  // Centred on the newest point, so the sums keep their precision at 4.5e9.
  const anchor = points.at(-1) ?? { id: FALLBACK_ANCHOR.id, x: dayNumber(FALLBACK_ANCHOR.day) };
  let daysPerId = 1 / FALLBACK_IDS_PER_DAY, offset = 0;
  if (points.length >= MIN_PAIRS) {
    const mean = f => points.reduce((sum, p) => sum + f(p), 0) / points.length;
    const mi = mean(p => p.id - anchor.id), mx = mean(p => p.x - anchor.x);
    daysPerId = mean(p => (p.id - anchor.id - mi) * (p.x - anchor.x - mx)) / mean(p => (p.id - anchor.id - mi) ** 2);
    offset = mx - daysPerId * mi;
  }
  const now = dayNumber(today);
  return (url) => {
    const id = linkedinIdOf(url);
    return id ? Math.max(0, Math.round(now - (anchor.x + offset + daysPerId * (id - anchor.id)))) : null;
  };
}

/** fitLinkedinAge over a scan-history.tsv; a missing file gives the fallback. */
export function linkedinAgeFromHistory(historyPath, today) {
  const sightings = [];
  forEachScanHistoryLine(historyPath, (line) => {
    if (line.includes('linkedin.com')) sightings.push({ url: scanHistoryCell(line, 'url'), day: scanHistoryCell(line, 'first_seen') });
  });
  return fitLinkedinAge(sightings, today);
}
