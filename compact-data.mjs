#!/usr/bin/env node
/**
 * compact-data.mjs — keep the two files the dashboard re-parses small.
 *
 * Fork-only (config/local-paths.txt). Run weekly by the sweep in runner.mjs.
 *
 *   node compact-data.mjs [--dry-run] [--history-days 30] [--keep-processed 1000]
 *
 * scan-history.tsv: rows whose status is observational (skipped_title,
 * skipped_location, ...) never pin a URL for dedup, see
 * OBSERVATIONAL_SCAN_HISTORY_STATUSES, but scan.mjs's age filter still reads
 * their first_seen/posted_at. Once older than --history-days, a redundant one
 * moves to data/scan-history-archive.tsv: per posting the row with the earliest
 * date stays, as does any row with attribute columns (requisition_id onward),
 * so no posting's date moves later. Every other status stays.
 *
 * pipeline.md: entries under `## Processed` past the newest --keep-processed
 * move to data/pipeline-archive.md. A finished entry pins its URL only until
 * scan-history releases it, and scan-history still holds those URLs, so dedup is
 * unchanged. Entries whose URL is not in scan-history stay, since the pipeline is
 * their only pin.
 *
 * Both rewrites run under the same lock scan.mjs takes for each file, replace
 * the file atomically (temp + rename), and only then append to the archive.
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { writeFileAtomic } from './tracker-utils.mjs';
import { join } from 'node:path';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { withPipelineLock } from './pipeline-lock.mjs';
import { OBSERVATIONAL_SCAN_HISTORY_STATUSES, SCAN_HISTORY_COLUMNS, scanHistoryCell } from './lib/scan-history-columns.mjs';
import { historyDayBound, seenJobKey } from './scan.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const URL_RE = /https?:\/\/[^\s|)~]+/;

// Columns after normalized_company (requisition_id, language, listing_key, ...)
// feed per-posting attributes in scan.mjs; a row carrying any of them stays.
const EXTRA_FROM = SCAN_HISTORY_COLUMNS.indexOf('requisition_id');

/** The date bound scan.mjs's earliestHistoryDates takes from one row. */
function rowBound(line, status) {
  const seen = historyDayBound(scanHistoryCell(line, 'first_seen'));
  const posted = status === 'skipped_dup' ? NaN : historyDayBound(scanHistoryCell(line, 'posted_at'));
  return Math.min(Number.isNaN(seen) ? Infinity : seen, Number.isNaN(posted) ? Infinity : posted);
}

/**
 * Split scan-history text into kept and archived lines. Pure.
 *
 * An old observational row is archived only when it is redundant: the scan's
 * age filter takes each posting's earliest first_seen/posted_at across ALL its
 * rows, observational ones included, so per posting key the row holding that
 * earliest bound always stays, and so does any row carrying attribute columns.
 */
export function splitHistory(text, { days = 30, today = new Date().toISOString().slice(0, 10) } = {}) {
  const lines = text.replace(/\r/g, '').split('\n');
  const header = lines[0] ?? '';
  const cols = header.split('\t');
  if (cols[0] !== 'url' || !cols.includes('first_seen') || !cols.includes('status')) {
    return { header, keep: lines.slice(1).filter(Boolean), archive: [] };
  }
  const cutoff = new Date(Date.parse(today) - days * 86_400_000).toISOString().slice(0, 10);
  const rows = [];
  const minAll = new Map();
  const heldByKept = new Set();
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const status = (scanHistoryCell(line, 'status') || 'added').trim();
    const firstSeen = scanHistoryCell(line, 'first_seen');
    const key = seenJobKey(scanHistoryCell(line, 'url').trim());
    const bound = rowBound(line, status);
    const candidate = Boolean(key) && OBSERVATIONAL_SCAN_HISTORY_STATUSES.has(status)
      && /^\d{4}-\d{2}-\d{2}/.test(firstSeen) && firstSeen.slice(0, 10) < cutoff
      && !line.split('\t').slice(EXTRA_FROM).some((c) => c.trim());
    rows.push({ line, key, bound, candidate });
    if (key && !(minAll.get(key) <= bound)) minAll.set(key, bound);
  }
  for (const r of rows) if (!r.candidate && r.key && r.bound === minAll.get(r.key)) heldByKept.add(r.key);
  const keep = [];
  const archive = [];
  for (const r of rows) {
    if (r.candidate && !heldByKept.has(r.key) && r.bound === minAll.get(r.key)) {
      heldByKept.add(r.key);
      keep.push(r.line);
    } else (r.candidate ? archive : keep).push(r.line);
  }
  return { header, keep, archive };
}

/** Split pipeline.md into the kept document and the archived Processed entries. Pure. */
export function splitPipeline(text, { keepProcessed = 1000, historyUrls = new Set() } = {}) {
  const lines = text.replace(/\r/g, '').split('\n');
  const start = lines.findIndex((l) => /^##\s+Processed\s*$/i.test(l.trim()));
  if (start < 0) return { doc: text, archive: [] };
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l.trim()));
  if (end < 0) end = lines.length;
  const out = [];
  const archive = [];
  let entries = 0;
  for (const line of lines.slice(start + 1, end)) {
    if (!/^\s*- \[/.test(line)) { out.push(line); continue; }
    entries++;
    const url = (line.match(URL_RE) || [])[0];
    if (entries <= keepProcessed || !url || !historyUrls.has(url)) out.push(line);
    else archive.push(line);
  }
  const doc = [...lines.slice(0, start + 1), ...out, ...lines.slice(end)].join('\n');
  return { doc, archive };
}

function arg(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] != null ? Number(argv[i + 1]) : fallback;
}

const USAGE = 'Usage: node compact-data.mjs [--dry-run] [--history-days 30] [--keep-processed 1000]';

export async function main(argv = process.argv.slice(2), root = getCareerOpsRoot()) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const dryRun = argv.includes('--dry-run');
  const days = arg(argv, '--history-days', 30);
  const keepProcessed = arg(argv, '--keep-processed', 1000);
  const historyPath = join(root, 'data', 'scan-history.tsv');
  const pipelinePath = join(root, 'data', 'pipeline.md');
  const stamp = new Date().toISOString().slice(0, 10);

  if (existsSync(historyPath)) {
    const run = () => {
      const { header, keep, archive } = splitHistory(readFileSync(historyPath, 'utf8'), { days });
      console.log(`scan-history: keep ${keep.length}, archive ${archive.length}`);
      if (dryRun || !archive.length) return;
      const archivePath = join(root, 'data', 'scan-history-archive.tsv');
      // Archive first, then rewrite atomically. If the append fails (the archive
      // open in Excel, a full disk) the live file is untouched; a crash between
      // the two can at worst archive the same rows twice, never lose them.
      appendFileSync(archivePath, (existsSync(archivePath) ? '' : header + '\n') + archive.join('\n') + '\n');
      writeFileAtomic(historyPath, [header, ...keep].join('\n') + '\n');
    };
    dryRun ? run() : await withPipelineLock(historyPath, async () => run());
  }

  if (existsSync(pipelinePath)) {
    const historyUrls = new Set();
    if (existsSync(historyPath)) for (const l of readFileSync(historyPath, 'utf8').split('\n')) historyUrls.add(l.slice(0, l.indexOf('\t')));
    const run = () => {
      const text = readFileSync(pipelinePath, 'utf8');
      const { doc, archive } = splitPipeline(text, { keepProcessed, historyUrls });
      console.log(`pipeline.md: archive ${archive.length} processed entries`);
      if (dryRun || !archive.length) return;
      // Same order as the history: archive, then rewrite.
      appendFileSync(join(root, 'data', 'pipeline-archive.md'), `\n## Processed (archived ${stamp})\n\n${archive.join('\n')}\n`);
      writeFileAtomic(pipelinePath, doc);
    };
    dryRun ? run() : await withPipelineLock(pipelinePath, async () => run());
  }
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(await main());
