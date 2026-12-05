// How current Home's data is: the last portal scan (data/scan-runs.tsv) and,
// when the cloud runner has pushed at least once, the last read-copy push to D1
// (data/cloud-sync.json, stamped by cloud/sync-runner.mjs). Pure, so the
// thresholds are testable without a clock.

const HOUR = 3_600_000;

// The alert task scans at 07:00 and 19:00, so a healthy scan is under ~12h old;
// a missed run (PC asleep, logged out) tips it past a day.
const SCAN = { ok: 14 * HOUR, warn: 48 * HOUR };
// The runner pushes on every pass, even with nothing changed, so an hour without
// one means it stopped; a day means the phone copy is stale.
const CLOUD = { ok: 1 * HOUR, warn: 24 * HOUR };

/** "just now", "5m ago", "3h ago", "2d ago". */
export function ago(iso, now = new Date()) {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)}h ago`;
  return `${Math.floor(min / 1440)}d ago`;
}

function tone(iso, limits, now) {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return null;
  return ms <= limits.ok ? "ok" : ms <= limits.warn ? "warn" : "danger";
}

/**
 * @param {{ scan: { at: string, status: string } | null, cloud: { at: string } | null }} input
 * @param {Date} [now]
 * @returns {{ key: "scan" | "cloud", label: string, when: string, at: string | null, tone: "ok" | "warn" | "danger" }[]}
 */
export function freshness({ scan, cloud }, now = new Date()) {
  const items = [];
  const scanTone = scan && tone(scan.at, SCAN, now);
  if (!scanTone) {
    items.push({ key: "scan", label: "Scanned", when: "never", at: null, tone: "danger" });
  } else {
    const failed = scan.status !== "completed";
    items.push({
      key: "scan",
      label: failed ? `Scan ${scan.status}` : "Scanned",
      when: ago(scan.at, now),
      at: scan.at,
      tone: failed && scanTone === "ok" ? "warn" : scanTone,
    });
  }
  // No stamp means the runner was never set up on this PC: say nothing rather than "never".
  const cloudTone = cloud && tone(cloud.at, CLOUD, now);
  if (cloudTone) items.push({ key: "cloud", label: "Cloud synced", when: ago(cloud.at, now), at: cloud.at, tone: cloudTone });
  return items;
}
