import fs from "node:fs";
import path from "node:path";
import { Suspense } from "react";
import { pdfReadyReportNumbers, pipelineSummary, readAwaitingAges, readCommuteIndex, readInboxAges, readTrackerShape, readTriageProfile, readLinkedReport, requestReportReader, userRoot, withAppliedDates, withCloseDates, withPostingDates, type Application, type InboxJob } from "@/lib/career-ops";
import { parseReport } from "@/lib/format";
import { applyPostingUrl } from "@/lib/posting-url.mjs";
import { hideableStatus, openDecisionStatus, rowHiddenReason } from "@/lib/pipeline-freshness.mjs";
import { reportNumberFromCell } from "@/lib/apply/cv-selection.mjs";
import { pendingInbox } from "@/lib/inbox-pending.mjs";
import { PipelineView } from "@/components/pipeline-view";
import { pipelineTab } from "@/lib/pipeline-navigation.mjs";
import { orderInbox, scorePosting } from "@/lib/core/inbox-rank.mjs";
import { applyInboxFit, loadFitTargets } from "@/lib/inbox-fit-profile.mjs";
import { localDay } from "@/lib/home/awaiting.mjs";
import { COMMUTE_FILE, commuteByRow, type CommuteCell } from "@/lib/pipeline-commute.mjs";
import { alertRunNote, pendingUrls } from "@/lib/alert-run.mjs";

export const dynamic = "force-dynamic"; // always read fresh local files

// Above this many pending postings the inbox ships only the best fits: every
// row is serialized into the page, and a phone pays for each one. ?all=1 sends all.
const INBOX_SHIP_CAP = 300;

// Tracker tabs show the inbox only as a count, so they get the count and not
// the postings. The inbox is most of the page payload on a large pipeline.
export default async function PipelinePage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; all?: string | string[]; focus?: string | string[]; run?: string | string[] }> }) {
  const { tab, all, focus, run } = await searchParams;
  const onInbox = pipelineTab(tab) === "INBOX";
  const summary = pipelineSummary();
  const reportUrlOf = reportUrlReader();
  const applications = await withPostingDates(await withAppliedDates(await withCloseDates(summary.applications)), linkedReportUrlOf);
  const { inbox } = summary;
  const pending = pendingInbox(inbox);
  const fitted = onInbox ? withInboxFit(pending) : null;
  if (fitted && !all && fitted.jobs.length > INBOX_SHIP_CAP) {
    const kept = orderInbox(fitted.jobs, "fit").slice(0, INBOX_SHIP_CAP);
    // The alert mail's ?focus= link must find its posting past the cap too.
    const wanted = typeof focus === "string" ? fitted.jobs.find((job) => job.url === focus) : undefined;
    fitted.jobs = wanted && !kept.includes(wanted) ? [...kept, wanted] : kept;
  }
  const trackerShape = readTrackerShape();
  // Tracker row numbers whose tailored CV is indexed (data/pdf-index.tsv) AND on
  // disk; the tracker's own PDF emoji can drift from what output/ really holds.
  // Rows are keyed the way /api/cv-pdf?application= resolves them: through the
  // report cell, so a row with no resolvable report never gets a dead link.
  // Skipped on the inbox tab, which has no table.
  // One manifest read for the whole table, not one per row (#6974: per-row
  // lookups took 8 s on a 5,000-row tracker).
  const cvRows: string[] = [];
  if (!onInbox) {
    const rowReports = applications.flatMap((a) => {
      const report = reportNumberFromCell(a.report);
      return report !== null && report > 0 ? [{ n: a.n, report }] : [];
    });
    const ready = await pdfReadyReportNumbers(new Set(rowReports.map((r) => r.report)));
    for (const r of rowReports) if (ready.has(r.report)) cvRows.push(r.n);
  }
  const inboxAges = fitted ? await readInboxAges(fitted.jobs.map((job) => job.url), localDay()) : {};
  // Closed postings leave the tracker tabs by default. Only an open decision
  // has its report read for a posting URL; a Discarded or Skip row is closed by
  // its note or URL cell.
  // Read on INBOX too: the EVALUATED and ALL tab counts there must match what
  // opening those tabs lists.
  const hiddenRows: Record<string, string> = {};
  const candidates = applications.filter((a) => hideableStatus(a.status));
  const ages = await readAwaitingAges(candidates, localDay(), (app) => {
    if (!openDecisionStatus(app.status)) return "";
    return applyPostingUrl(reportUrlOf(app), app.url, app.applyLink);
  });
  for (const app of candidates) {
    const reason = rowHiddenReason(app, ages[app.n]);
    if (reason) hiddenRows[app.n] = reason;
  }
  // Drive times from the commute plugin's data/commute.tsv. No file means no
  // plugin: no column and no filter. A file that cannot be read is reported
  // above the table instead of taking the page down. The inbox has no table.
  let commute: Record<string, CommuteCell> | null = null;
  let commuteError: string | null = null;
  if (!onInbox) {
    try {
      const index = readCommuteIndex();
      if (index?.error) commuteError = index.error;
      else if (index) commute = commuteByRow(applications, index, reportUrlOf);
    } catch (err) {
      commuteError = `${COMMUTE_FILE} could not be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}), so drive times are not shown.`;
    }
  }
  return (
    <Suspense>
      <PipelineView
        applications={applications}
        inboxAges={inboxAges}
        inbox={fitted ? fitted.jobs : null}
        inboxCount={pending.length}
        inboxFitError={fitted?.error ?? null}
        trackerShape={trackerShape}
        cvRows={cvRows}
        hiddenRows={hiddenRows}
        commute={commute}
        commuteError={commuteError}
        triage={onInbox ? readTriageProfile() : undefined}
        alertNote={onInbox && typeof run === "string" ? readAlertRunNote(run, typeof focus === "string" ? focus : "") : null}
      />
    </Suspense>
  );
}

/** What changed since the alert mail a link came from (lib/alert-run.mjs),
 *  with its times in this machine's zone. Any file it cannot read only costs
 *  the note. */
function readAlertRunNote(run: string, focus: string) {
  const data = path.join(userRoot(), "data");
  const read = (name: string) => {
    try {
      return fs.readFileSync(path.join(data, name), "utf-8");
    } catch {
      return "";
    }
  };
  let state = null;
  try {
    state = JSON.parse(read("alert-state.json") || "null");
  } catch {
    // A torn state file reads as no snapshot.
  }
  const note = alertRunNote({ run, focus, state, pending: pendingUrls(read("pipeline.md")), prunedTsv: read("pruned-log.tsv") });
  if (!note) return null;
  const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return { ...note, builtAt: when(note.builtAt), focusLeft: note.focusLeft && { ...note.focusLeft, at: when(note.focusLeft.at) } };
}

/** The report's `**URL:**` field per tracker row, read once per row for both
 *  the closed-posting check and the commute join. "" when the row has no
 *  report or it cannot be read. */
function reportUrlReader(): (app: Application) => string {
  const readReport = requestReportReader();
  const urls = new Map<string, string>();
  return (app) => {
    const key = `${app.n}\0${app.report}`;
    let url = urls.get(key);
    if (url === undefined) {
      // One unreadable report must not take the whole list down: its row only loses the URL.
      let content = "";
      try {
        content = readReport(app)?.content ?? "";
      } catch {
        // The report page shows the read error itself.
      }
      url = parseReport(content).fields.find((field) => field.label === "URL")?.value ?? "";
      urls.set(key, url);
    }
    return url;
  };
}

/** The report URL for a row's own linked report only. Unlike reportUrlReader it
 *  never falls back to the report whose number equals the row's, which can
 *  belong to another role (#1733), so a row without a linked report stays
 *  undated. */
function linkedReportUrlOf(app: Application): string {
  let content: string | null = null;
  try {
    content = readLinkedReport(app);
  } catch {
    // One unreadable report only leaves its row undated.
  }
  return content ? (parseReport(content).fields.find((field) => field.label === "URL")?.value ?? "") : "";
}

function withInboxFit(jobs: InboxJob[]): { jobs: InboxJob[]; error: string | null } {
  return applyInboxFit(jobs, loadFitTargets, (job, targets) => ({
    ...job,
    fit: scorePosting({
      title: job.role,
      location: job.location ?? "",
      pay: job.compensation ?? "",
      rankStamp: job.rankStamp ?? null,
    }, targets),
  }));
}
