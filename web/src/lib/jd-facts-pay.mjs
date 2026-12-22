// data/jd-facts.tsv (written by enrich-jd.mjs) holds the pay each posting's
// cached description advertises. A pipeline row whose board sent no pay takes
// it from there, in the scan's own cell format ("120000-160000 USD"), so the
// inbox grade and the Companies pay column read it like any other.

/**
 * @param {string} text the jd-facts.tsv file
 * @returns {Map<string, string>} posting URL to pay cell
 */
export function parseJdFactsPay(text) {
  const lines = String(text).split(/\r?\n/);
  const head = (lines[0] ?? "").split("\t");
  const [iu, il, ih] = ["url", "comp_low", "comp_high"].map((k) => head.indexOf(k));
  const pay = new Map();
  if (iu < 0 || il < 0 || ih < 0) return pay;
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const low = Number(cells[il]) || 0;
    const high = Number(cells[ih]) || 0;
    if (!cells[iu] || (low <= 0 && high <= 0)) continue;
    pay.set(cells[iu], low > 0 && high > 0 && low !== high ? `${low}-${high} USD` : `${Math.max(low, high)} USD`);
  }
  return pay;
}
