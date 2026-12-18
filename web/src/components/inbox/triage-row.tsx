"use client";

import { ageChipText } from "@/lib/inbox-age-chip.mjs";
import Link from "next/link";
import { motion } from "motion/react";
import { AlertTriangle, Bookmark, BookmarkCheck, Loader2, X, CirclePause } from "lucide-react";
import type { AwaitingAge, InboxJob } from "@/lib/career-ops";
import type { AtsSource } from "@/lib/explore";
import { ATS_LABEL } from "@/lib/explore";
import { SENIORITY_LABEL, SENIORITY_ORDER, type Seniority } from "@/lib/inbox";
import { unscoredInboxHref } from "@/lib/posting-url.mjs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { listItem } from "@/components/ui/motion";
import { CompanyLogo } from "@/components/company-logo";
import { cn } from "@/lib/cn";
import { ageLabels } from "@/lib/home/awaiting-age.mjs";
import { inboxScoreTarget } from "@/lib/inbox-score-target.mjs";
import { useT } from "@/components/i18n-provider";
import type { T } from "@/lib/i18n";

const ELIGIBILITY_WARNING = "Location may not be eligible from where you can work: verify";

export type RowScore = { score: number | null; tone: "good" | "warn" | "bad" | "muted"; jobId: string; running: boolean; reportN?: number | null; needsReview?: boolean };

function agoLabel(t: T, age: number | null): string | null {
  if (age == null) return null;
  if (age <= 0) return t("today");
  if (age === 1) return t("yesterday");
  if (age < 7) return t("{n}d ago", { n: age });
  if (age < 30) return t("{n}w ago", { n: Math.floor(age / 7) });
  return t("{n}mo ago", { n: Math.floor(age / 30) });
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
  seniority,
  eligibility,
  targetSeniority,
  scored,
  postingAge,
  selected,
  shortlisted,
  onToggleSelect,
  onSave,
  onSkip,
  focus = false,
}: {
  ref?: React.Ref<HTMLLIElement>;
  index: number;
  cursor: boolean;
  job: InboxJob;
  source: AtsSource | null;
  age: number | null;
  reason?: string;
  seniority?: Seniority | null;
  eligibility?: "ok" | "warn" | null;
  targetSeniority?: Seniority | null;
  scored?: RowScore;
  /** Days since found, days since posted, and the last open or closed check. */
  postingAge?: AwaitingAge;
  selected: boolean;
  shortlisted: boolean;
  onToggleSelect: () => void;
  onSave: () => void;
  onSkip: () => void;
  /** Focus view: the page's own Skip/Save buttons act on the row, so it drops its checkbox and buttons and wraps its text. */
  focus?: boolean;
}) {
  const t = useT();
  const ago = agoLabel(t, age);
  const labels = postingAge ? ageLabels(postingAge) : null;
  const target = inboxScoreTarget(scored);
  const evaluated = target.evaluated;
  const postingHref = unscoredInboxHref(job.url, evaluated);
  const title = (
    <>
      <span className="truncate font-medium text-foreground">{job.company}</span>
      <span className="truncate text-muted"><span className="max-sm:hidden"> · </span>{job.role}</span>
    </>
  );
  // Zero-token warnings (never from an evaluation), complementing the fit reason:
  // a role scoped below the candidate's OWN target level from config/profile.yml.
  const seniorityMismatch =
    !!seniority && !!targetSeniority && SENIORITY_ORDER.indexOf(seniority) > SENIORITY_ORDER.indexOf(targetSeniority);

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
        focus && "py-4 [&_*]:whitespace-normal",
      )}
    >
      {/* multi-select — power-user batch to shortlist */}
      {!focus && <label className="-m-2 grid shrink-0 place-items-center p-2 max-sm:min-h-11 max-sm:min-w-11">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggleSelect}
          aria-label={t("Select {company} {role}", { company: job.company, role: job.role })}
          className="size-4 accent-brand focus-ring"
        />
      </label>}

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
          {job.location && (
            <span className="inline-flex items-center gap-0.5 truncate">
              {eligibility === "warn" && (
                <span role="img" aria-label={ELIGIBILITY_WARNING} title={ELIGIBILITY_WARNING} className="inline-flex shrink-0">
                  <AlertTriangle aria-hidden="true" className="size-3 text-warn" />
                </span>
              )}
              {job.location}
            </span>
          )}
          {seniorityMismatch && targetSeniority && seniority && (
            <span
              className="rounded bg-warn-soft px-1 py-px font-medium text-warn"
              title={`Below your ${SENIORITY_LABEL[targetSeniority]} target: likely not worth a score`}
            >
              {SENIORITY_LABEL[seniority]} ⚠
            </span>
          )}
          {source && <span className="rounded-md bg-surface-muted px-1 py-px font-medium text-muted">{ATS_LABEL[source]}</span>}
          {/* labels already carry found, posted and open: ago would repeat the posted age. */}
          {ago && !labels && <span>{ageChipText(t, ago, job.postedFromScan)}</span>}
          {labels && (
            <span data-testid="row-age" className="flex flex-wrap gap-x-2 tabular-nums">
              <span>{labels.found}</span>
              <span>{labels.posted}</span>
              <span className={cn("font-medium", postingAge?.open.state === "closed" ? "text-bad-text" : postingAge?.open.state === "open" ? "text-brand-text" : undefined)}>{labels.open}</span>
            </span>
          )}
          {reason ? <span className="text-muted">{reason}</span> : null}
          {!evaluated && <span className="italic text-muted">{t("not scored")}</span>}
        </p>
      </div>

      {/* EVALUADA state (right-aligned, visually distinct from raw rows) */}
      {scored?.needsReview ? (
        <div className="flex shrink-0 items-center gap-1">
          <Link href={`/jobs/${scored.jobId}`} className="flex items-center gap-1.5 rounded-md text-xs text-warn focus-ring max-sm:min-h-11">
            <CirclePause aria-hidden className="size-3.5" /> {t("Needs review")}
          </Link>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onSkip}
            title={t("Skip — hide from the inbox")}
            aria-label={t("Skip {company} {role}", { company: job.company, role: job.role })}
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
              <span className="text-brand-text max-sm:hidden">{t("Scoring…")}</span>
            </>
          ) : target.showScore ? (
            <Badge tone={scored!.tone}>{scored!.score}/5</Badge>
          ) : (
            <span className="text-brand-text">{t("Report")}</span>
          )}
        </Link>
      ) : focus ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={onSave}
            title={shortlisted ? t("In your shortlist") : t("Save to shortlist")}
            aria-label={`Save ${job.company} to shortlist`}
            aria-pressed={shortlisted}
            className={cn(
              "gap-1 max-sm:min-w-11",
              shortlisted ? "text-brand-text hover:bg-transparent hover:text-brand-text" : "text-muted hover:text-brand-text",
            )}
          >
            {shortlisted ? <BookmarkCheck aria-hidden className="size-4" /> : <Bookmark aria-hidden className="size-4" />}
            <span className="max-sm:hidden">{shortlisted ? t("Shortlisted") : t("Shortlist")}</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onSkip}
            title={t("Skip — hide from the inbox")}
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
