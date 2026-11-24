import fs from "node:fs";

/** @type {Map<string, {mtimeMs: number, size: number, parse: Function, value: unknown}>} */
const cache = new Map();

/**
 * `parse(text)` of `file`, reused while the file's mtime and size are
 * unchanged. data/pipeline.md runs to megabytes and a single render reads it
 * from several places, so re-parsing per caller dominated request time.
 *
 * Every caller gets the same object back: treat it as read-only.
 * Returns null when the file is missing or unreadable, as the uncached
 * readers did.
 *
 * @template T
 * @param {string} file
 * @param {(text: string) => T} parse
 * @returns {T | null}
 */
export function readParsed(file, parse) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    cache.delete(file);
    return null;
  }
  const hit = cache.get(file);
  if (hit && hit.parse === parse && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return /** @type {T} */ (hit.value);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // A write landing between stat and read caches new text under the old stat;
  // the next call sees the new stat and re-parses, so it self-corrects.
  const value = parse(text);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parse, value });
  return value;
}
