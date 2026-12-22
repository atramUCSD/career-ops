"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, CircleHelp, ExternalLink, Send } from "lucide-react";
import { PanelFindings } from "@/components/panel-findings";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { listItem } from "@/components/ui/motion";
import { cn } from "@/lib/cn";
import type { PanelRun } from "@/lib/core/hiring-panel";

export type ReviewBullet = {
  text: string;
  source: "verbatim-in-cv.md" | "reworded" | "story-bank claim";
  closest: string | null;
  claims: { story: string; claim: string; bucket: "derived-unverified" | "user-cannot-confirm" }[];
};

export type PacketAnswer = {
  id: string;
  label: string;
  required: boolean;
  value: string;
  /** profile = stated in profile.yml, drafted = written by the planner, blank = left empty. */
  source: "profile" | "drafted" | "blank";
  /** The planner flagged its own answer as needing confirmation. */
  check: boolean;
};

/** apply-runner's packet (lib/apply/review-packet.mjs). `ready` = a filled
 *  Greenhouse form whose approval hash the submit run must reproduce. */
export type ReviewPacket = {
  status: "ready" | "parked";
  parked: string | null;
  hash: string | null;
  /** A submit click was started for this packet, so it may have been sent. */
  clickStarted: boolean;
  url: string;
  shot: string | null;
  answers: PacketAnswer[];
};

export type ReviewItem = {
  n: string;
  company: string;
  role: string;
  /** Report FILE number (zero-padded) — the approve target; null when unresolved. */
  report: string | null;
  jdUnread: boolean;
  htmlMissing: boolean;
  bullets: ReviewBullet[];
  /** Newest hiring-panel run on this report, read-only. */
  panel: PanelRun | null;
  packet: ReviewPacket | null;
  /** Why the last approved submit stopped before the click, or null. */
  submitFailed: string | null;
  flagged: boolean;
};

const SOURCE_TONE: Record<ReviewBullet["source"], string> = {
  "verbatim-in-cv.md": "border-border text-muted",
  reworded: "border-info/30 text-info-text",
  "story-bank claim": "border-warn/50 text-warn",
};

/** The per-application review list. The approve control lives ONLY inside the
 *  expanded detail, below the delta — one application at a time, no batch
 *  approve. "Approve & submit" only records the approval; the fork-local
 *  apply-runner does the submitting, after re-checking the packet's hash. */
export function ReviewQueue({ items }: { items: ReviewItem[] }) {
  const router = useRouter();
  const [open, setOpen] = useState<string | null>(items.find((i) => i.flagged)?.n ?? null);
  const [approved, setApproved] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");

  if (items.length === 0) {
    return (
      <Card inset>
        <p className="text-sm text-muted">
          Nothing awaiting review. Prepare applications from the inbox shortlist and they land here.
        </p>
      </Card>
    );
  }

  async function approve(item: ReviewItem) {
    if (!item.report) return;
    const hash = item.packet?.status === "ready" ? item.packet.hash : null;
    setBusy(item.n);
    setErr("");
    try {
      const r = await fetch("/api/prepare/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(hash ? { report: item.report, submit: true, hash } : { report: item.report }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || d.msg || "Approve failed.");
        return;
      }
      setApproved((s) => new Set(s).add(item.n));
      router.refresh(); // re-read the tracker so the row leaves the queue
    } catch {
      setErr("Couldn’t reach the approve endpoint.");
    } finally {
      setBusy(null);
    }
  }

  return (
    // relative: popLayout pins an approved item absolutely while it fades out.
    <div className="relative space-y-3">
      <AnimatePresence initial={false} mode="popLayout">
      {items.map((item) => {
        const isOpen = open === item.n;
        const done = approved.has(item.n);
        const oneTap = item.packet?.status === "ready";
        return (
          <motion.div key={item.n} {...listItem}>
          <Card inset className="p-0">
            {/* Whole-row disclosure target: kept a raw button (Button centers and pads a control). */}
            <button
              type="button"
              onClick={() => {
                setOpen(isOpen ? null : item.n);
                setErr("");
              }}
              aria-expanded={isOpen}
              className={cn(
                "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150 ease-out hover:bg-surface-hover focus-ring max-sm:min-h-11",
                isOpen ? "rounded-t-xl" : "rounded-xl",
              )}
            >
              {isOpen ? (
                <ChevronDown aria-hidden className="size-4 shrink-0 text-faint" />
              ) : (
                <ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />
              )}
              <span className="min-w-0 flex-1 truncate text-sm">
                <span className="font-medium">{item.company}</span>
                <span className="text-muted"> — {item.role}</span>
              </span>
              {item.bullets.some((b) => b.claims.length > 0) && (
                <Chip tone="amber">
                  <AlertTriangle aria-hidden className="size-3" /> <span className="max-sm:sr-only">unverified figures</span>
                </Chip>
              )}
              {item.jdUnread && (
                <Chip tone="amber">
                  <AlertTriangle aria-hidden className="size-3" /> <span className="max-sm:sr-only">JD unread</span>
                </Chip>
              )}
              {item.panel && item.panel.questions > 0 && (
                <Chip tone="amber">
                  <CircleHelp aria-hidden className="size-3" />{" "}
                  <span className="max-sm:sr-only">
                    {item.panel.questions} panel {item.panel.questions === 1 ? "question" : "questions"}
                  </span>
                </Chip>
              )}
              {done && (
                <Chip tone="green">
                  <Check aria-hidden className="size-3" /> <span className="max-sm:sr-only">approved</span>
                </Chip>
              )}
            </button>

            {isOpen && (
              <div className="border-t border-border px-4 py-4">
                {item.submitFailed && (
                  <p className="mb-3 text-sm">Not sent: the last submit stopped before the click ({item.submitFailed}). Approve again to retry.</p>
                )}
                {item.packet && <Packet packet={item.packet} />}
                <Delta item={item} />

                {item.panel && (
                  <div className="mt-4 border-t border-border pt-4">
                    <PanelFindings run={item.panel} />
                  </div>
                )}

                {/* Approve renders per application, below the delta — never in
                    the list, never in bulk. It only stamps the Notes marker;
                    submitting the application remains a human act elsewhere. */}
                <div className="mt-4 flex items-center gap-3 border-t border-border pt-4">
                  <Button
                    variant={done ? "soft" : "secondary"}
                    disabled={!item.report || done}
                    loading={busy === item.n}
                    onClick={() => approve(item)}
                    // The approved state reads as a result, not a dimmed control.
                    className={cn("shrink-0", done && "disabled:opacity-100")}
                  >
                    {busy !== item.n && (oneTap ? <Send aria-hidden className="size-4" /> : <Check aria-hidden className="size-4" />)}
                    {done ? "Approved" : oneTap ? "Approve & submit" : "Approve"}
                  </Button>
                  {!oneTap && item.packet?.url && (
                    <a
                      href={item.packet.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-md text-sm text-brand-text transition-colors duration-150 ease-out hover:underline focus-ring max-sm:min-h-11"
                    >
                      <ExternalLink aria-hidden className="size-4" /> Open posting
                    </a>
                  )}
                  <span className="text-xs text-faint">
                    {!item.report
                      ? "No report resolved for this row — can’t approve."
                      : oneTap
                        ? done
                          ? "Submitting on the PC. The result comes by mail."
                          : "Submits exactly the form above, from the PC. Anything changed since it was filled stops it."
                        : done
                          ? "Marked ready — submit it yourself when you’re ready."
                          : `Marks report #${item.report} approved. You submit the application yourself.`}
                  </span>
                </div>
                <AnimatePresence initial={false}>
                  {err && (
                    <motion.p key="err" {...listItem} role="alert" className="mt-2 text-xs text-bad-text">
                      {err}
                    </motion.p>
                  )}
                </AnimatePresence>
              </div>
            )}
          </Card>
          </motion.div>
        );
      })}
      </AnimatePresence>
    </div>
  );
}

function Delta({ item }: { item: ReviewItem }) {
  if (item.htmlMissing) {
    return (
      <p className="text-sm text-muted">
        Tailored CV not found for this row (scratch HTML missing) — re-run prepare to regenerate it.
      </p>
    );
  }
  if (item.bullets.length === 0) {
    return <p className="text-sm text-muted">No changes versus cv.md — the tailored CV reuses your bullets as-is.</p>;
  }
  return (
    <ul className="space-y-3">
      {item.bullets.map((b, i) => (
        <li key={i} className="text-sm">
          <div className="flex items-start gap-2">
            <span
              className={cn(
                "eyebrow mt-0.5 shrink-0 rounded-md border px-1.5 py-0.5 text-2xs",
                SOURCE_TONE[b.source],
              )}
            >
              {b.source}
            </span>
            <span className="min-w-0">{b.text}</span>
          </div>
          {b.closest && <p className="mt-1 pl-2 text-xs text-faint">was: {b.closest}</p>}
          {b.claims.map((c, j) => (
            <p key={j} className="mt-1 flex items-start gap-1.5 pl-2 text-xs text-warn">
              <AlertTriangle className="mt-0.5 size-3 shrink-0" />
              <span>
                “{c.claim}” is {c.bucket}
                {c.story ? ` (story: ${c.story})` : ""} — confirm it before approving.
              </span>
            </p>
          ))}
        </li>
      ))}
    </ul>
  );
}

/** The filled form and every answer in it, drafted ones marked. */
function Packet({ packet }: { packet: ReviewPacket }) {
  const shown = packet.answers.filter((a) => a.value || a.required);
  return (
    <div className="mb-4 space-y-3 border-b border-border pb-4">
      {packet.status === "parked" && (
        <p className="flex items-start gap-1.5 text-sm text-warn">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span title={packet.parked ?? undefined}>Apply by hand. {(packet.parked ?? "").replace(/^[a-z-]+:\s*/, "")}</span>
        </p>
      )}
      {packet.shot && (
        // eslint-disable-next-line @next/next/no-img-element -- a local screenshot served by /api/output, not an optimisable asset
        <img src={packet.shot} alt="The filled application form" loading="lazy" className="w-full rounded-xl border border-border" />
      )}
      {shown.length > 0 && (
        <ul className="space-y-2">
          {shown.map((a) => (
            <li key={a.id} className="text-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{a.label || a.id}</span>
                {a.source === "drafted" && <Chip tone="amber">drafted</Chip>}
                {a.check && <Chip tone="amber">planner unsure</Chip>}
              </div>
              <p className={cn("mt-0.5 whitespace-pre-wrap", a.value ? "text-muted" : "text-warn")}>{a.value || "left blank"}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Chip({ tone, children }: { tone: "amber" | "green"; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "eyebrow inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-2xs font-medium",
        tone === "amber" ? "border-warn/50 text-warn" : "border-good/30 text-brand-text",
      )}
    >
      {children}
    </span>
  );
}
