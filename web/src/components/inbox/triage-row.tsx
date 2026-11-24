"use client";

import Link from "next/link";
import { motion } from "motion/react";
import { Bookmark, BookmarkCheck, Loader2, X, CirclePause } from "lucide-react";
import type { InboxJob } from "@/lib/career-ops";
import type { AtsSource } from "@/lib/explore";
import { ATS_LABEL } from "@/lib/explore";
import { unscoredInboxHref } from "@/lib/posting-url.mjs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { listItem } from "@/components/ui/motion";
import { CompanyLogo } from "@/components/company-logo";
import { cn } from "@/lib/cn";
import { inboxScoreTarget } from "@/lib/inbox-score-target.mjs";

export type RowScore = { score: number | null; tone: "good" | "warn" | "bad" | "muted"; jobId: string; running: boolean; reportN?: number | null; needsReview?: boolean };

function agoLabel(age: number | null): string | null {
  if (age == null) return null;
  if (age <= 0) return "today";
  if (age === 1) return "yesterday";
  if (age < 7) return `${age}d ago`;
  if (age < 30) return `${Math.floor(age / 7)}w ago`;
  return `${Math.floor(age / 30)}mo ago`;
}

// One raw posting in the triage list. Shows ONLY cheap, free signals + an honest
// "not scored" (CRUDA) — never a fake match%. Once its shortlist eval finishes it
// flips to EVALUADA (a real A–F badge). Save→shortlist / Skip→hidden are free + undoable.
// `ref` reaches the motion.li so AnimatePresence popLayout can measure an exiting row.
export function TriageRow({
  ref,
  index,
  cursor,
  job,
  source,
  age,
  reason,
  scored,
  selected,
  shortlisted,
  onToggleSelect,
  onSave,
  onSkip,
}: {
  ref?: React.Ref<HTMLLIElement>;
  index: number;
  cursor: boolean;
  job: InboxJob;
  source: AtsSource | null;
  age: number | null;
  reason?: string;
  scored?: RowScore;
  selected: boolean;
  shortlisted: boolean;
  onToggleSelect: () => void;
  onSave: () => void;
  onSkip: () => void;
}) {
  const ago = agoLabel(age);
  const target = inboxScoreTarget(scored);
  const evaluated = target.evaluated;
  const postingHref = unscoredInboxHref(job.url, evaluated);
  const title = (
    <>
      <span className="truncate font-medium text-foreground">{job.company}</span>
      <span className="truncate text-muted"><span className="max-sm:hidden"> · </span>{job.role}</span>
    </>
  );

  return (
    <motion.li
      ref={ref}
      {...listItem}
      // motion owns inline opacity, so the evaluated dim rides the animate target.
      animate={{ ...listItem.animate, opacity: evaluated ? 0.95 : 1 }}
      data-triage-index={index}
      className={cn(
        "flex items-center gap-2.5 px-3 py-2.5 transition-colors duration-150 ease-out sm:gap-3 sm:px-4",
        selected ? "bg-brand-soft/50" : "hover:bg-surface-hover",
        cursor && "ring-2 ring-inset ring-brand",
      )}
    >
      {/* multi-select — power-user batch to shortlist */}
      <label className="-m-2 grid shrink-0 place-items-center p-2 max-sm:min-h-11 max-sm:min-w-11">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelect}
          aria-label={`Select ${job.company} ${job.role}`}
          className="size-4 accent-brand focus-ring"
        />
      </label>

      <CompanyLogo name={job.company} size={20} />

      <div className="min-w-0 flex-1">
        <p className="truncate text-sm max-sm:flex max-sm:flex-col">
          {postingHref ? (
            <a href={postingHref} target="_blank" rel="noreferrer" className="rounded-sm hover:text-brand-text focus-ring max-sm:flex max-sm:flex-col">
              {title}
            </a>
          ) : (
            title
          )}
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-faint">
          {job.location && <span className="truncate">{job.location}</span>}
          {source && <span className="rounded-md bg-surface-muted px-1 py-px font-medium text-muted">{ATS_LABEL[source]}</span>}
          {ago && <span>{ago}</span>}
          {reason ? <span className="text-muted">{reason}</span> : null}
          {!evaluated && <span className="italic text-muted">not scored</span>}
        </p>
      </div>

      {/* EVALUADA state (right-aligned, visually distinct from raw rows) */}
      {scored?.needsReview ? (
        <div className="flex shrink-0 items-center gap-1">
          <Link href={`/jobs/${scored.jobId}`} className="flex items-center gap-1.5 rounded-md text-xs text-warn focus-ring max-sm:min-h-11">
            <CirclePause aria-hidden className="size-3.5" /> Needs review
          </Link>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onSkip}
            title="Skip — hide from the inbox"
            aria-label={`Skip ${job.company} ${job.role}`}
            className="text-faint"
          >
            <X aria-hidden className="size-4" />
          </Button>
        </div>
      ) : evaluated && target.href ? (
        <Link
          href={target.href}
          aria-label={
            scored!.running
              ? `Scoring ${job.company}`
              : target.showScore
                ? `${job.company} scored ${scored!.score}/5`
                : `Open the ${job.company} report`
          }
          className="flex shrink-0 items-center gap-1.5 rounded-md text-xs focus-ring max-sm:min-h-11"
        >
          {scored!.running ? (
            <>
              <Loader2 aria-hidden className="size-3.5 text-brand-text motion-safe:animate-spin" />
              <span className="text-brand-text max-sm:hidden">Scoring…</span>
            </>
          ) : target.showScore ? (
            <Badge tone={scored!.tone}>{scored!.score}/5</Badge>
          ) : (
            <span className="text-brand-text">Report</span>
          )}
        </Link>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={onSave}
            title={shortlisted ? "In your shortlist" : "Save to shortlist"}
            aria-label={`Save ${job.company} to shortlist`}
            aria-pressed={shortlisted}
            className={cn(
              "gap-1 max-sm:min-w-11",
              shortlisted ? "text-brand-text hover:bg-transparent hover:text-brand-text" : "text-muted hover:text-brand-text",
            )}
          >
            {shortlisted ? <BookmarkCheck aria-hidden className="size-4" /> : <Bookmark aria-hidden className="size-4" />}
            <span className="max-sm:hidden">{shortlisted ? "Saved" : "Save"}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onSkip}
            title="Skip — hide from the inbox"
            aria-label={`Skip ${job.company}`}
            className="text-faint"
          >
            <X aria-hidden className="size-4" />
          </Button>
        </div>
      )}
    </motion.li>
  );
}
