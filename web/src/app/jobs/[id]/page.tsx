"use client";

import { use } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { noMarkdownImages } from "@/lib/markdown-options.mjs";
import { ArrowLeft, Loader2, Wrench, CircleDot, Check, X, CirclePause } from "lucide-react";
import { evaluationGateForJob, isLegacyMissingReportMessage, jobOutputForDisplay } from "@/lib/job-gate.mjs";
import { notFound, useSearchParams } from "next/navigation";
import { useJobs } from "@/components/jobs/job-store";
import { missingWorker } from "@/lib/job-route.mjs";
import JobLoading from "./loading";
import { BackLink } from "@/components/back-link";
import { pipelineQuery } from "@/lib/pipeline-navigation.mjs";
import { HeroGlow } from "@/components/hero-glow";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CoverAnswers } from "@/components/jobs/cover-answers";
import { JobResultActions } from "@/components/jobs/job-result-actions";
import { useT } from "@/components/i18n-provider";

const PAGE = "mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24";

export default function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { jobs, ready } = useJobs();
  const t = useT();
  const job = jobs.find((j) => j.id === id);
  const query = pipelineQuery(useSearchParams().toString());
  const pipelineHref = `/pipeline${query ? `?${query}` : ""}`;

  if (!ready) return <JobLoading />;
  if (missingWorker({ ready, ids: jobs.map((j) => j.id), id })) notFound();
  if (!job) notFound();

  const gate = evaluationGateForJob(job);
  const displayOutput = jobOutputForDisplay(job);
  return (
    <div className={PAGE}>
      <BackLink
        href={pipelineHref}
        className="inline-flex items-center gap-1.5 rounded-md text-sm text-muted focus-ring transition-colors duration-150 ease-out hover:text-brand-text max-sm:min-h-11"
      >
        <ArrowLeft aria-hidden className="size-4" /> {t("Pipeline")}
      </BackLink>

      <div className="mt-6 space-y-8">
        {/* overflow-hidden clips HeroGlow; nothing focusable inside, so no outline is cut. */}
        <Card as="section" className="dot-bg overflow-hidden bg-surface/40">
          {job.status === "running" && <HeroGlow />}
          <div className="relative z-10">
            <p className="eyebrow flex items-center gap-2 text-2xs font-semibold text-muted">
              {job.status === "running" ? (
                <><Loader2 aria-hidden className="size-3 animate-spin text-brand-text" /> {t("working")}</>
              ) : gate || job.status === "gated" ? (
                <><CirclePause aria-hidden className="size-3 text-warn" /> {t("needs review")}</>
              ) : job.status === "done" ? (
                <><Check aria-hidden className="size-3 text-brand-text" /> {t("done")}</>
              ) : (
                <><X aria-hidden className="size-3 text-bad-text" /> {t("error")}</>
              )}
            </p>
            <h1 className="mt-2 font-display text-2xl tracking-tight text-landing">{job.title}</h1>
            {job.subtitle && <p className="mt-1 text-sm text-muted">{job.subtitle}</p>}
            {job.status === "done" && job.result?.score != null && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Badge tone={job.result.tone}>{job.result.score}/5</Badge>
                {job.result.summary && <span className="text-sm text-muted">{job.result.summary}</span>}
              </div>
            )}
          </div>
        </Card>

        {gate && (
          <section aria-label={t("Evaluation needs review")} className="rounded-2xl border border-warn/30 bg-warn-soft p-5">
            <h2 className="font-medium text-foreground">{gate.confirmationRequired ? t("Review your conditions before continuing") : t("Evaluation stopped by your conditions")}</h2>
            <p className="mt-2 text-sm text-muted">{gate.message}</p>
            <p className="mt-2 text-sm text-muted">
              {gate.legacy ? t("The saved output records an evaluation stop. The earlier run's process exit could not be verified; its technical details are kept below.") : t("No score or evaluation report was created. Your conditions were kept.")}
            </p>
            <Button type="button" variant="secondary" size="sm" className="mt-3" onClick={() => window.dispatchEvent(new CustomEvent("co-assistant"))}>
              {t("Open assistant to review")}
            </Button>
            {gate.legacy && (
              <details className="mt-3 text-sm text-muted">
                <summary className="cursor-pointer font-medium">{t("Earlier run details")}</summary>
                <p className="mt-2 break-words">{job.steps.at(-1)?.label}</p>
              </details>
            )}
          </section>
        )}

        <section>
          <h2 className="eyebrow mb-3 text-xs font-semibold text-muted">Steps</h2>
          <ol className="space-y-2">
            {job.steps.map((s, i) => (
              <li key={i} className="flex items-start gap-2.5 text-sm">
                {s.kind === "tool" ? (
                  <Wrench aria-hidden className="mt-0.5 size-3.5 shrink-0 text-brand-text" />
                ) : (
                  <CircleDot aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
                )}
                <span className={s.kind === "tool" ? "font-medium" : "text-muted"}>
                  {gate?.legacy && isLegacyMissingReportMessage(s.label)
                    ? t("Earlier run returned no report. Review the recorded stop and technical details above.")
                    : s.kind === "tool" ? t("Using {label}", { label: s.label }) : s.label}
                </span>
              </li>
            ))}
            {job.status === "running" && (
              <li className="flex items-center gap-2.5 text-sm text-muted">
                <Loader2 aria-hidden className="size-3.5 animate-spin text-brand-text" /> {t("thinking…")}
              </li>
            )}
          </ol>
        </section>

        {job.kind === "cover" && <CoverAnswers brief={job.brief} />}

        {job.text && (
          <section>
            <h2 className="eyebrow mb-3 text-xs font-semibold text-muted">{t("Output")}</h2>
            <Card className="report-prose bg-surface/40 [&>:last-child]:mb-0">
              <ReactMarkdown remarkPlugins={[remarkGfm]} {...noMarkdownImages}>{displayOutput}</ReactMarkdown>
            </Card>
            {displayOutput !== job.text && (
              <details className="mt-3 text-sm text-muted">
                <summary className="cursor-pointer font-medium">{t("Raw worker output")}</summary>
                <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg border border-border p-3 text-xs">{job.text}</pre>
              </details>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
