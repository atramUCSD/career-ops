/**
 * posting-class.mjs — what kind of posting is this?
 *
 * featuresFor() turns facts career-ops already has about a posting into named
 * signals. classify() is naive Bayes in log-odds: each axis starts at its log
 * prior, every present signal adds its LLR per axis value, correlated signals
 * are clamped per group, and a softmax per axis gives the marginals. The axes
 * are treated as independent, so the joint over cells is their product.
 */

const norm = (s) => String(s ?? '').trim().toLowerCase();

/** Employer tags for a company name, from matrix.employers. */
export function employerTags(company, matrix) {
  const name = norm(company);
  if (!name) return [];
  return Object.entries(matrix.employers ?? {})
    .filter(([, names]) => (names ?? []).some((n) => norm(n) === name))
    .map(([tag]) => tag);
}

/**
 * @param {{ company?: string, via?: string, repostCount?: number, ageDays?: number,
 *   liveness?: 'active'|'expired'|'uncertain', legitimacy?: string,
 *   reqId?: string, evergreenDeclared?: boolean }} posting
 * @returns {string[]} signal names present
 */
export function featuresFor(posting, matrix) {
  const out = employerTags(posting.company, matrix).map((t) => `tag:${t}`);
  if (posting.via) out.push('via_agency');
  if (posting.company === '?') out.push('employer_withheld');
  const reposts = posting.repostCount ?? 0;
  if (reposts >= 4) out.push('repost_4plus');
  else if (reposts >= 2) out.push('repost_2plus');
  if ((posting.ageDays ?? 0) >= 60) out.push('long_lived');
  if (posting.evergreenDeclared) out.push('evergreen_declared');
  if (posting.reqId) out.push('req_id');
  if (posting.liveness === 'uncertain') out.push('liveness_uncertain');
  if (posting.liveness === 'expired') out.push('liveness_expired');
  const legit = norm(posting.legitimacy);
  if (legit.startsWith('suspicious')) out.push('legit_suspicious');
  else if (legit.startsWith('proceed with caution')) out.push('legit_caution');
  return out.filter((s) => s in (matrix.signals ?? {}));
}

const clamp = (x, cap) => Math.max(-cap, Math.min(cap, x));

function softmax(logits) {
  const max = Math.max(...Object.values(logits));
  const exp = Object.fromEntries(Object.entries(logits).map(([k, v]) => [k, Math.exp(v - max)]));
  const z = Object.values(exp).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries(exp).map(([k, v]) => [k, v / z]));
}

const entropy = (dist) => -Object.values(dist).reduce((h, p) => (p > 0 ? h + p * Math.log2(p) : h), 0);

/**
 * @param {string[]} signals
 * @returns {{ marginals: Record<string, Record<string, number>>, cells: Array<{ cell: string, values: Record<string,string>, p: number }>,
 *   entropy: number, contributions: Record<string, Record<string, Record<string, number>>> }}
 *   contributions[axis][value][signal] is each signal's raw LLR, for the explainer.
 */
export function classify(signals, matrix) {
  const marginals = {};
  const contributions = {};
  for (const [axis, priors] of Object.entries(matrix.axes)) {
    contributions[axis] = {};
    const logits = {};
    for (const [value, prior] of Object.entries(priors)) {
      const byGroup = new Map();
      const ungrouped = [];
      contributions[axis][value] = {};
      for (const name of new Set(signals)) {
        const sig = matrix.signals[name];
        const llr = sig?.[axis]?.[value];
        if (!llr) continue;
        contributions[axis][value][name] = llr;
        if (sig.group) byGroup.set(sig.group, (byGroup.get(sig.group) ?? 0) + llr);
        else ungrouped.push(llr);
      }
      let logit = Math.log(prior);
      for (const llr of ungrouped) logit += llr;
      for (const [group, sum] of byGroup) logit += clamp(sum, matrix.groups[group]);
      logits[value] = logit;
    }
    marginals[axis] = softmax(logits);
  }

  let cells = [{ values: {}, p: 1 }];
  for (const [axis, dist] of Object.entries(marginals)) {
    cells = cells.flatMap((c) => Object.entries(dist).map(([v, p]) => ({ values: { ...c.values, [axis]: v }, p: c.p * p })));
  }
  cells = cells
    .map((c) => ({ cell: Object.values(c.values).join('/'), ...c }))
    .sort((a, b) => b.p - a.p);

  const h = Object.values(marginals).reduce((sum, d) => sum + entropy(d), 0);
  return { marginals, cells, entropy: h, contributions };
}
