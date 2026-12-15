// Match bands over the inbox's deterministic fit score (0-5, core/inbox-rank.mjs).
// The inbox has no callback score per row, so the bands follow fit, the same
// number the default sort already uses. Highest band first.
export const FIT_BANDS = /** @type {const} */ (["premier", "strong", "ordinary", "low"]);
const FLOORS = { premier: 4, strong: 3, ordinary: 2, low: -Infinity };

/** @param {unknown} score @returns {(typeof FIT_BANDS)[number] | "unranked"} */
export function fitBand(score) {
  if (typeof score !== "number" || !Number.isFinite(score)) return "unranked";
  return FIT_BANDS.find((band) => score >= FLOORS[band]) ?? "low";
}

/**
 * Count rows per band, in band order, unranked last; empty bands are left out.
 * @param {Iterable<unknown>} scores
 * @returns {{ band: ReturnType<typeof fitBand>, count: number }[]}
 */
export function bandCounts(scores) {
  const counts = new Map();
  for (const score of scores) {
    const band = fitBand(score);
    counts.set(band, (counts.get(band) ?? 0) + 1);
  }
  return /** @type {const} */ ([...FIT_BANDS, "unranked"]).filter((band) => counts.has(band)).map((band) => ({ band, count: counts.get(band) }));
}
