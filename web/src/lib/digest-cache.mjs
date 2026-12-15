import fs from "node:fs";
import path from "node:path";

/**
 * A stamp over everything the alert digest can read: each file directly in
 * data/ and config/, plus portals.yml, cv.md and the reports/ folder itself.
 * The digest (notify-email composeRun -> buildModel) takes ~9 s on a real
 * history, and Home asks for it on every load, but its inputs change only when
 * a scan, a prune or an edit writes one of these files.
 * ponytail: a file in a subfolder of data/ is not stamped; add it if the
 * digest ever reads one.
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
    for (const name of names) add(path.join(root, dir, name));
  }
  for (const rel of ["portals.yml", "cv.md", "reports"]) add(path.join(root, rel));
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
