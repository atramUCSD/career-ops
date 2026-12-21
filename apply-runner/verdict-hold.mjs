/**
 * Why a report may not be submitted unattended, or null. The 1-5 score is not
 * enough: a hard stop forces final_decision to Skip and leaves the score alone
 * (lib/score-action.mjs), so a 4.6 can still be a job to skip.
 *
 * Fails closed. A report with no readable Machine Summary, or one that does not
 * list its hard stops, is held: a submit cannot be taken back.
 */

import { loadMachineSummary } from "../lib/machine-summary.mjs";
import { normalizeUrl } from "../url-key.mjs";

// The age at which the scan stops taking a posting (max_posting_age_days).
export const OLD_REPOST_DAYS = 45;

/**
 * @param {string} markdown - the evaluation report
 * @param {object} [ctx]
 * @param {string} [ctx.url] - the posting
 * @param {{firstSeen: string, repostCount: number, appearances: {url: string}[]}[]} [ctx.clusters]
 *   - detect-reposts.mjs clusters for the company
 * @param {Date} [ctx.now]
 * @returns {string | null}
 */
export function verdictHold(markdown, { url = "", clusters = [], now = new Date() } = {}) {
  const summary = loadMachineSummary(markdown);
  const held = (why) => `held-by-verdict: ${why}`;
  const stops = summary?.hard_stops;
  if (Array.isArray(stops) && stops.length) return held(`hard stop: ${stops.map(String).join("; ")}`.slice(0, 280));
  const decision = String(summary?.final_decision ?? "").trim();
  if (decision !== "Apply") return held(decision ? `the evaluation says ${decision}` : "the report has no final decision");
  if (!Array.isArray(stops)) return held("the report does not list its hard stops");
  const key = normalizeUrl(url);
  for (const c of clusters) {
    const days = Math.floor((now - Date.parse(c.firstSeen)) / 86_400_000);
    if (key && days >= OLD_REPOST_DAYS && c.appearances.some((a) => normalizeUrl(a.url) === key)) {
      return held(`reposted ${c.repostCount} times since ${c.firstSeen}`);
    }
  }
  return null;
}
