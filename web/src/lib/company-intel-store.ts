import fs from "node:fs";
import path from "node:path";
import { loadYaml } from "@/lib/core/yaml-document.mjs";
import { codeFile, portalsConfigPath, readApplications, readInbox, userRoot } from "@/lib/career-ops";
import { atomicWrite } from "@/lib/core/safe-write";
import { getProfilePath } from "@/lib/core/profile-path.mjs";
import { readJsonFile } from "@/lib/json-file.mjs";
import { loadYamlDoc } from "@/lib/yaml-doc.mjs";
import { watchedCompanies } from "@/lib/portals-config.mjs";
import { postingHref } from "@/lib/posting-url.mjs";
import { DEFAULT_WEIGHTS, RATING_KEYS, aggregateCompanies, sanitizeIntel, sanitizeUserEdits } from "@/lib/company-intel.mjs";

// Server-only. data/company-intel.json holds the web-researched company facts and
// the user's own ratings. It is a derived, web-owned file: nothing in the core
// reads it, and nothing in it ever reaches a CV, a form answer or the tracker.

export type RatingKey = "roleFit" | "interest" | "comp";
export type Weights = Record<RatingKey, number>;
export type IntelRecord = NonNullable<ReturnType<typeof sanitizeIntel>>;
export type UserEdits = NonNullable<ReturnType<typeof sanitizeUserEdits>>;
export type IntelEntry = { name: string; intel?: IntelRecord; user?: UserEdits };
export type IntelFile = { version: 1; weights: Weights; companies: Record<string, IntelEntry> };
export type CompanyRow = ReturnType<typeof aggregateCompanies>[number];

export function companyIntelPath(): string {
  return path.join(userRoot(), "data", "company-intel.json");
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Each weight as an integer 0..5; a missing or junk value takes the default. */
export function cleanWeights(raw: unknown): Weights {
  const src = isObj(raw) ? raw : {};
  const out = { ...DEFAULT_WEIGHTS } as Weights;
  for (const k of RATING_KEYS as RatingKey[]) {
    const n = Number(src[k]);
    if (src[k] !== null && src[k] !== "" && Number.isFinite(n)) out[k] = Math.min(5, Math.max(0, Math.round(n)));
  }
  return out;
}

// The page dereferences these without guards, so a hand-edited record that lacks
// one must fail here, as a named-file error, rather than crash the whole view.
const intelShapeOk = (v: unknown) =>
  v === undefined ||
  (isObj(v) && isObj(v.ai) && Array.isArray(v.competitors) && Array.isArray(v.news) && Array.isArray(v.sources) && typeof v.researchedAt === "string");

/** ENOENT is an empty store. Anything else (bad JSON, wrong shape) throws an
 *  Error naming the file, and no caller writes over it. Pass `file` when the
 *  caller resolved the profile earlier than now (a long research run). */
export function readCompanyIntel(file = companyIntelPath()): IntelFile {
  let raw: unknown;
  try {
    // JSON.parse never yields undefined, so it marks the missing file unambiguously.
    raw = readJsonFile(file, undefined);
  } catch (e) {
    throw new Error(`Could not read ${file}: ${e instanceof Error ? e.message : String(e)}. It was left untouched.`);
  }
  if (raw === undefined) return emptyStore();
  const bad = (why: string) => new Error(`${file} ${why}. It was left untouched; fix or move it to start a new one.`);
  if (!isObj(raw) || raw.version !== 1) throw bad("is not a version 1 company-intel file");
  if (!isObj(raw.companies)) throw bad("has no companies map");
  for (const [key, entry] of Object.entries(raw.companies)) {
    if (!isObj(entry) || typeof entry.name !== "string") throw bad(`has a malformed entry "${key}"`);
    if (!intelShapeOk(entry.intel)) throw bad(`has a malformed research record for "${key}"`);
    if (entry.user !== undefined && !isObj(entry.user)) throw bad(`has malformed ratings for "${key}"`);
  }
  // Null prototype: keys come from company names and request bodies, so "__proto__"
  // or "constructor" must be plain entries, never the prototype.
  return { version: 1, weights: cleanWeights(raw.weights), companies: Object.assign(Object.create(null), raw.companies) };
}

function emptyStore(): IntelFile {
  return { version: 1, weights: { ...DEFAULT_WEIGHTS } as Weights, companies: Object.create(null) };
}

// One server process, so a module-level chain serializes every read-modify-write.
// ponytail: in-process only; a second writer (another server, the CLI) would need a file lock.
let chain: Promise<unknown> = Promise.resolve();

export function updateCompanyIntel(mutate: (file: IntelFile) => void | IntelFile, file = companyIntelPath()): Promise<IntelFile> {
  const run = chain.then(() => {
    const current = readCompanyIntel(file);
    const next = mutate(current) ?? current;
    writeWithDailyBackup(file, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  });
  chain = run.catch(() => {});
  return run;
}

const BACKUPS_KEPT = 7;

// atomicWriteWithBackup copies the whole file on every write, and this file is
// written on every star, rating, notes blur and slider settle, so data/ would
// fill with copies. One snapshot per day (the state before that day's first
// edit), last BACKUPS_KEPT days kept.
function writeWithDailyBackup(file: string, content: string) {
  const prefix = `${path.basename(file)}.bak-`;
  let made = false;
  try {
    // EXCL: today's snapshot already exists after the first write of the day.
    fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().slice(0, 10)}`, fs.constants.COPYFILE_EXCL);
    made = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // ENOENT: no store yet, nothing to keep. Any other failure stops the write, as backup() does.
    if (code !== "ENOENT" && code !== "EEXIST") throw e;
  }
  atomicWrite(file, content);
  if (!made) return;
  try {
    const dir = path.dirname(file);
    const old = fs.readdirSync(dir).filter((n) => n.startsWith(prefix)).sort().slice(0, -BACKUPS_KEPT);
    for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  } catch {
    /* pruning is housekeeping; the write already succeeded */
  }
}

const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

/** A few lines from the active profile for the research prompt. Best-effort: "" on any error. */
export function readProfileSummary(): string {
  try {
    const p = loadYaml(fs.readFileSync(getProfilePath(userRoot()), "utf8"));
    if (!isObj(p)) return "";
    const roles = isObj(p.target_roles) ? p.target_roles : {};
    const primary = Array.isArray(roles.primary) ? roles.primary.map(str).filter(Boolean) : [];
    const archetypes = Array.isArray(roles.archetypes)
      ? roles.archetypes.map((a) => (isObj(a) ? str(a.name) : str(a))).filter(Boolean)
      : [];
    const n = p.narrative;
    const narrative = (isObj(n) ? [str(n.headline), str(n.exit_story)].filter(Boolean).join(". ") : str(n)).slice(0, 400);
    const comp = isObj(p.compensation) ? p.compensation : {};
    const city = isObj(p.location) ? str(p.location.city) : "";
    return [
      primary.length ? `Target roles: ${primary.join(", ")}` : "",
      archetypes.length ? `Archetypes: ${archetypes.join(", ")}` : "",
      narrative ? `Narrative: ${narrative}` : "",
      str(comp.target_range) ? `Target compensation: ${str(comp.target_range)}` : "",
      str(comp.minimum) ? `Minimum compensation: ${str(comp.minimum)}` : "",
      city ? `Based in: ${city}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return "";
  }
}

function readWatchedNames(): string[] {
  const { doc, seeded } = loadYamlDoc(portalsConfigPath(userRoot()), codeFile("templates", "portals.example.yml"));
  // Disabled boards are listed in portals.yml but not scanned, so they are not "watched".
  return seeded ? [] : watchedCompanies(doc.toJS()).filter((c) => c.enabled).map((c) => c.name);
}

function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * Every company row the page shows, from what career-ops already holds. Each
 * source is best-effort so a bare checkout still renders; only the store's own
 * error is reported, because that is the file this feature writes.
 */
export function loadCompanyRows(): { rows: CompanyRow[]; store: IntelFile; storeError: string | null } {
  const applications = attempt(readApplications, []);
  const inbox = attempt(() => readInbox(applications).filter((j) => !j.done), []);
  const watched = attempt(readWatchedNames, []);
  let store = emptyStore();
  let storeError: string | null = null;
  try {
    store = readCompanyIntel();
  } catch (e) {
    storeError = e instanceof Error ? e.message : String(e);
  }
  const rows = aggregateCompanies({
    applications: applications.map((a) => ({
      company: a.company,
      role: a.role,
      url: postingHref(a.url) || postingHref(a.applyLink),
      status: a.status,
      score: a.score,
      report: a.report,
    })),
    inbox: inbox.map((j) => ({ company: j.company, role: j.role, url: j.url, location: j.location, compensation: j.compensation })),
    watched,
    store,
  });
  return { rows, store, storeError };
}
