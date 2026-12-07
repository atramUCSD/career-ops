/**
 * posting-matrix.mjs — load the posting-class matrix in three layers:
 * system defaults (posting-matrix.defaults.yml), the user's overrides
 * (config/profile.yml → scoring.posting_matrix), then learned per-cell
 * callback rates (data/posting-matrix-learned.yml; calibrate() in
 * posting-priority.mjs computes them, no CLI writes the file yet). A missing
 * user file is fine; a file that exists but does not parse is an error, never
 * a silent fallback to defaults.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadYaml } from './yaml-document.mjs';
import { getCareerOpsRoot, getProfilePath } from '../path-resolver.mjs';

const CODE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATE_PATH = join(CODE_ROOT, 'posting-matrix.defaults.yml');
export const LEARNED_FILE = join('data', 'posting-matrix-learned.yml');

function readYaml(path, { required = false } = {}) {
  if (!existsSync(path)) {
    if (required) throw new Error(`posting matrix: missing ${path}`);
    return null;
  }
  try {
    return loadYaml(readFileSync(path, 'utf8')) ?? {};
  } catch (err) {
    throw new Error(`posting matrix: cannot parse ${path}: ${err.message}`);
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Objects merge key by key; arrays and scalars from `over` replace. */
export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

export function validateMatrix(m) {
  const errors = [];
  for (const [axis, priors] of Object.entries(m.axes ?? {})) {
    const values = Object.values(priors);
    if (!values.every((p) => Number.isFinite(p) && p > 0)) errors.push(`axes.${axis}: priors must be positive numbers`);
    const sum = values.reduce((a, b) => a + b, 0);
    if (Math.abs(sum - 1) > 1e-6) errors.push(`axes.${axis}: priors sum to ${sum}, not 1`);
  }
  for (const [name, sig] of Object.entries(m.signals ?? {})) {
    if (sig.group && !(sig.group in (m.groups ?? {}))) errors.push(`signals.${name}: unknown group ${sig.group}`);
    for (const [axis, llrs] of Object.entries(sig)) {
      if (axis === 'group') continue;
      if (!m.axes?.[axis]) { errors.push(`signals.${name}: unknown axis ${axis}`); continue; }
      for (const [value, llr] of Object.entries(llrs)) {
        if (!(value in m.axes[axis])) errors.push(`signals.${name}.${axis}: unknown value ${value}`);
        if (!Number.isFinite(llr)) errors.push(`signals.${name}.${axis}.${value}: not a finite number`);
      }
    }
  }
  if (!(m.calibration?.silence_half_life_days > 0)) errors.push('calibration.silence_half_life_days must be positive');
  if (!(m.calibration?.prior_strength > 0)) errors.push('calibration.prior_strength must be positive');
  if (errors.length) throw new Error(`posting matrix invalid:\n  ${errors.join('\n  ')}`);
  return m;
}

/**
 * @param {{ templatePath?: string, profilePath?: string, learnedPath?: string }} [paths]
 *   Tests pass explicit paths; callers default to the resolved data root.
 */
export function loadMatrix(paths = {}) {
  const root = paths.profilePath && paths.learnedPath ? null : getCareerOpsRoot();
  const base = readYaml(paths.templatePath ?? TEMPLATE_PATH, { required: true });
  const profile = readYaml(paths.profilePath ?? getProfilePath(root));
  const learned = readYaml(paths.learnedPath ?? join(root, LEARNED_FILE));
  const over = profile?.scoring?.posting_matrix ?? {};
  const merged = deepMerge(base, over);
  // Employer lists add to the defaults instead of replacing them.
  for (const [tag, names] of Object.entries(over.employers ?? {})) {
    merged.employers[tag] = [...new Set([...(base.employers?.[tag] ?? []), ...(names ?? [])])];
  }
  merged.learned = learned?.cells ?? {};
  return validateMatrix(merged);
}
