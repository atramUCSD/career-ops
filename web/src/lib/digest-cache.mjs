import fs from "node:fs";
import path from "node:path";

/**
 * A stamp over everything the alert digest can read: each file directly in
 * data/ and config/, plus portals.yml, cv.md, the reports/ folder and the
 * data/jd-cache/ folder (weekSkills reads its files; enrich-jd adds them).
 * The digest (notify-email composeRun -> buildModel) takes ~9 s on a real
 * history, and Home asks for it on every load, but its inputs change only when
 * a scan, a prune or an edit writes one of these files.
 * The server's own logs are left out: a digest section that logs an error
 * would otherwise make every Home load miss the cache.
 * ponytail: other subfolders of data/ are not stamped; add one if the digest
 * ever reads it.
 *
 * @param {string} root the user root
 * @returns {string}
 */
export function digestStamp(root) {
  const parts = [];
  const add = (file) => {
    try {
      const st = fs.statSync(file, { bigint: true });
      parts.push(`${file}:${st.mtimeNs}:${st.size}`);
    } catch (err) {
      if (err && err.code === "ENOENT") parts.push(`${file}:missing`);
      else throw err;
    }
  };
  for (const dir of ["data", "config"]) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort();
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
    for (const name of names) if (!/^(web-log|runner-log)/.test(name)) add(path.join(root, dir, name));
  }
  for (const rel of ["portals.yml", "cv.md", "reports", "data/jd-cache"]) add(path.join(root, rel));
  return parts.join("\n");
}

const slots = new Map();

/**
 * `compute()` once per (key, stamp); the last value per key is kept. A throw is
 * not cached.
 * @template T
 * @param {string} key
 * @param {string} stamp
 * @param {() => T} compute
 * @returns {T}
 */
export function cachedByStamp(key, stamp, compute) {
  const hit = slots.get(key);
  if (hit && hit.stamp === stamp) return hit.value;
  const value = compute();
  slots.set(key, { stamp, value });
  return value;
}
