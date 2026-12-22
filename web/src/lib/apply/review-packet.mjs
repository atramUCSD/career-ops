/**
 * The apply packet behind a /review card (fork-only one-tap submit; see
 * CLAUDE.local.md). apply-runner/run.mjs prep writes packet.json, approval.txt
 * and filled.png into output/{NNN-company-role}/apply/. This module only reads
 * them, plus one append to data/apply-approvals.jsonl, which runner.mjs apply
 * drains. Nothing here clicks or submits anything.
 */
import fs from "node:fs";
import path from "node:path";

export const APPROVAL_HASH = /^[0-9a-f]{64}$/;
const SOURCES = new Set(["profile", "drafted", "blank"]);

/**
 * packet.json shaped for the review card, or null when there is none. A packet
 * is `ready` only with a well-formed hash; anything else reads as parked, which
 * the card shows as "apply by hand".
 *
 * @param {string} dir - the packet folder
 * @param {string} outputRoot - the user's output/ folder, for the screenshot URL
 */
export function readReviewPacket(dir, outputRoot) {
  let p;
  try {
    p = JSON.parse(fs.readFileSync(path.join(dir, "packet.json"), "utf8"));
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  const ready = p.status === "ready" && APPROVAL_HASH.test(String(p.hash ?? ""));
  const rel = path.relative(outputRoot, dir).split(path.sep).join("/");
  const answers = (Array.isArray(p.answers) ? p.answers : [])
    .filter((a) => a && typeof a.id === "string")
    .map((a) => ({
      id: a.id,
      label: String(a.label ?? ""),
      required: Boolean(a.required),
      value: String(a.value ?? ""),
      source: SOURCES.has(a.source) ? a.source : "blank",
      check: Boolean(a.check),
    }));
  return {
    status: ready ? "ready" : "parked",
    parked: ready ? null : String(p.parked ?? "not ready"),
    hash: ready ? p.hash : null,
    // Rendered as a link: only a web URL, never javascript: or a file path.
    url: typeof p.url === "string" && /^https?:\/\//i.test(p.url) ? p.url : "",
    shot: fs.existsSync(path.join(dir, "filled.png")) ? `/api/output?file=${encodeURIComponent(`output/${rel}/filled.png`)}` : null,
    // run.mjs writes submit-started.json before the click, so this outlives a
    // crash or timeout that lost the ledger line. Such a packet is never re-offered.
    clickStarted: ["submit-started.json", "submit.json"].some((f) => fs.existsSync(path.join(dir, f))),
    answers,
  };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Reports whose last submit was refused before the click, with no approval
 * since: report number to the ledger's outcome text.
 *
 * @param {string} dataRoot
 * @returns {Map<number, string>}
 */
export function failedSubmits(dataRoot) {
  const last = new Map();
  const clicked = new Set();
  for (const e of readJsonl(path.join(dataRoot, "data", "apply-ledger.jsonl"))) {
    if (e?.stage !== "submit") continue;
    if (e.clicked === false && e.at) last.set(e.report, e);
    else clicked.add(e.report);
  }
  for (const a of readJsonl(path.join(dataRoot, "data", "apply-approvals.jsonl"))) {
    if (last.has(a?.report) && a.at > last.get(a.report).at) last.delete(a.report);
  }
  return new Map([...last].filter(([report]) => !clicked.has(report)).map(([report, e]) => [report, String(e.outcome ?? "failed")]));
}

/** The hash an approval may name: the packet is ready and approval.txt agrees. */
export function currentApprovalHash(dir) {
  const packet = readReviewPacket(dir, dir);
  if (!packet?.hash) return null;
  try {
    return fs.readFileSync(path.join(dir, "approval.txt"), "utf8").trim() === packet.hash ? packet.hash : null;
  } catch {
    return null;
  }
}

/**
 * Record one approval. An append never truncates what is already there, so it
 * does not need safe-write's temp-and-rename; a duplicate line is harmless (the
 * drain keys on report and hash).
 */
export function appendApproval(dataRoot, { report, hash, at = new Date().toISOString() }) {
  if (!Number.isInteger(report) || !APPROVAL_HASH.test(hash)) throw new Error("approval needs a report number and a 64-hex hash");
  const file = path.join(dataRoot, "data", "apply-approvals.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at, report, hash })}\n`);
}
