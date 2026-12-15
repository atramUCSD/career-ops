"use client";

import { useEffect, useMemo, useState } from "react";
import type { InboxJob } from "@/lib/career-ops";
import { SENIORITY_ORDER, type Seniority } from "@/lib/inbox";
import { CRITERIA, DEFAULT_WEIGHTS, formulaScore, gradeRow, median, quadrant } from "@/lib/inbox-matrix.mjs";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useT } from "@/components/i18n-provider";
import type { RowScore } from "./triage-row";

const WEIGHTS_KEY = "career-ops:inbox-matrix-weights";
type Weights = Record<(typeof CRITERIA)[number], number>;
type Quadrant = ReturnType<typeof quadrant>;
export type MatrixRow = { job: InboxJob; fit?: { score: number } | null; age: number | null; seniority: Seniority | null; eligibility: "ok" | "warn" | null };

const W = 720, H = 400, L = 44, R = 16, T = 12, B = 40;
// Most fit scores are whole numbers, so rows would stack on one spot; a stable
// per-URL offset spreads them without moving a dot between renders.
function jitter(url: string): [number, number] {
  let h = 2166136261;
  for (let i = 0; i < url.length; i++) h = Math.imul(h ^ url.charCodeAt(i), 16777619);
  return [((h & 0xffff) / 0xffff) * 2 - 1, (((h >>> 16) & 0xffff) / 0xffff) * 2 - 1];
}
function readWeights(): Weights {
  try {
    const saved = JSON.parse(localStorage.getItem(WEIGHTS_KEY) || "null");
    if (saved && typeof saved === "object") return { ...DEFAULT_WEIGHTS, ...saved };
  } catch { /* storage blocked or bad JSON: defaults */ }
  return { ...DEFAULT_WEIGHTS };
}

export function InboxMatrix({
  rows,
  scoreByUrl,
  targets,
  targetSeniority,
  picked,
  onPick,
  onSkipPile,
}: {
  rows: MatrixRow[];
  scoreByUrl: Map<string, RowScore>;
  targets: Parameters<typeof gradeRow>[1];
  targetSeniority: Seniority | null;
  picked: string | null;
  onPick: (url: string) => void;
  onSkipPile: (jobs: InboxJob[]) => void;
}) {
  const t = useT();
  // Only mounted after the user picks Matrix, so reading storage here never runs on the server.
  const [weights, setWeights] = useState<Weights>(readWeights);
  useEffect(() => {
    try { localStorage.setItem(WEIGHTS_KEY, JSON.stringify(weights)); } catch { /* storage blocked */ }
  }, [weights]);

  const points = useMemo(() => rows.flatMap((row) => {
    const scored = scoreByUrl.get(row.job.url);
    const evaluated = typeof scored?.score === "number";
    const match = evaluated ? scored!.score! : row.fit?.score;
    if (typeof match !== "number") return [];
    const levelGap = row.seniority && targetSeniority ? SENIORITY_ORDER.indexOf(row.seniority) - SENIORITY_ORDER.indexOf(targetSeniority) : null;
    const grades = gradeRow({ title: row.job.role, location: row.job.location, pay: row.job.compensation, age: row.age, levelGap, eligibility: row.eligibility }, targets);
    const formula = formulaScore(grades, weights) ?? 50;
    return [{ row, match, formula, evaluated }];
  }), [rows, scoreByUrl, targets, targetSeniority, weights]);

  // Axes fit the data and the quadrants split at the medians: the inbox keeps
  // only the best fits, so 0..5 by 0..100 with fixed midpoints is one crowded corner.
  const frame = useMemo(() => {
    const matches = points.map((p) => p.match);
    const formulas = points.map((p) => p.formula);
    const xLo = Math.max(0, Math.floor(Math.min(5, ...matches)));
    const yLo = Math.max(0, Math.floor((Math.min(100, ...formulas) - 5) / 10) * 10);
    const split = { match: median(matches) ?? 2.5, formula: median(formulas) ?? 50 };
    const x = (v: number) => L + ((v - xLo + 0.25) / (5.5 - xLo)) * (W - L - R);
    const y = (v: number) => T + (1 - (v - yLo) / (100 - yLo)) * (H - T - B);
    const yStep = 100 - yLo > 50 ? 25 : 10;
    const yTicks = Array.from({ length: Math.floor((100 - yLo) / yStep) + 1 }, (_, i) => 100 - i * yStep);
    const xTicks = Array.from({ length: 6 - xLo }, (_, i) => xLo + i);
    // Rows at exactly the median count as strong, so the line sits halfway to the next score below.
    const below = matches.filter((m) => m < split.match);
    const splitLine = below.length ? (Math.max(...below) + split.match) / 2 : split.match;
    return { split, splitLine, x, y, yTicks, xTicks };
  }, [points]);
  const zoned = points.map((p) => ({ ...p, zone: quadrant(p.match, p.formula, frame.split) }));
  const counts: Record<Quadrant, number> = { sweet: 0, terms: 0, wishlist: 0, skip: 0 };
  for (const p of zoned) counts[p.zone] += 1;
  const pile = zoned.filter((p) => p.zone === "skip" && !p.evaluated).map((p) => p.row.job);
  const unplotted = rows.length - points.length;

  const label: Record<(typeof CRITERIA)[number], string> = {
    title: t("Job title"), pay: t("Pay vs your floor"), location: t("Location"), fresh: t("Freshness"), level: t("Level"),
  };
  const zones: { zone: Quadrant; text: string }[] = [
    { zone: "sweet", text: t("Sweet spot (top right)") },
    { zone: "terms", text: t("Good match, wrong terms (bottom right)") },
    { zone: "wishlist", text: t("Your wishlist, weaker match (top left)") },
    { zone: "skip", text: t("Skip pile (bottom left)") },
  ];
  const { x: px, y: py, split } = frame;

  return (
    <div className="mt-3 space-y-3">
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-5">
        {CRITERIA.map((key) => (
          <label key={key} className="text-xs text-muted">
            <span className="flex justify-between"><span>{label[key]}</span><span className="tabular-nums text-foreground">{weights[key]}</span></span>
            <input
              type="range"
              min={0}
              max={5}
              step={1}
              value={weights[key]}
              onChange={(e) => setWeights((w) => ({ ...w, [key]: Number(e.target.value) }))}
              className="mt-1 w-full accent-brand focus-ring max-sm:min-h-11"
            />
          </label>
        ))}
      </div>

      <div className="rounded-xl border border-border bg-surface/40 p-2">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="group" aria-label={t("Inbox matrix: match score across, your formula up")}>
          <rect x={px(frame.splitLine)} y={T} width={W - R - px(frame.splitLine)} height={py(split.formula) - T} className="fill-good/10" />
          {frame.xTicks.map((v) => (
            <g key={`x${v}`}>
              <line x1={px(v)} x2={px(v)} y1={T} y2={H - B} className="stroke-border opacity-50" />
              <text x={px(v)} y={H - B + 16} textAnchor="middle" className="fill-muted text-xs">{v}</text>
            </g>
          ))}
          {frame.yTicks.map((v) => (
            <g key={`y${v}`}>
              <line x1={L} x2={W - R} y1={py(v)} y2={py(v)} className="stroke-border opacity-50" />
              <text x={L - 8} y={py(v) + 4} textAnchor="end" className="fill-muted text-xs">{v}</text>
            </g>
          ))}
          <line x1={px(frame.splitLine)} x2={px(frame.splitLine)} y1={T} y2={H - B} strokeDasharray="4 4" className="stroke-muted" />
          <line x1={L} x2={W - R} y1={py(split.formula)} y2={py(split.formula)} strokeDasharray="4 4" className="stroke-muted" />
          <text x={(L + W - R) / 2} y={H - 4} textAnchor="middle" className="fill-muted text-xs">{t("Match score (evaluation, else fit) →")}</text>
          {points.map(({ row, match, formula, evaluated }) => {
            const [jx, jy] = jitter(row.job.url);
            const x = px(Math.min(5.2, match + jx * 0.18));
            const y = py(Math.min(100, formula + jy * 1.5));
            const on = picked === row.job.url;
            const name = `${row.job.company} · ${row.job.role}: ${t("match")} ${match}, ${t("formula")} ${formula}`;
            return (
              <g
                key={row.job.url}
                role="button"
                tabIndex={0}
                aria-label={name}
                aria-pressed={on}
                onClick={() => onPick(row.job.url)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(row.job.url); } }}
                style={{ transform: `translate(${x}px, ${y}px)` }}
                className="cursor-pointer outline-none transition-transform duration-300 ease-in-out motion-reduce:transition-none [&:focus-visible>circle:last-of-type]:stroke-brand"
              >
                <title>{name}</title>
                <circle r={11} className="fill-transparent" />
                <circle r={on ? 7 : 5} strokeWidth={2} className={cn(evaluated ? "fill-info" : "fill-good", on ? "stroke-foreground" : "stroke-surface")} />
              </g>
            );
          })}
        </svg>
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 px-2 pb-1 text-xs text-muted">
          <span>{t("Up: your formula (0–100)")}</span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-good" />{t("Not scored (fit)")}</span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-info" />{t("Evaluated")}</span>
          <span>{t("Dashed lines: medians")}</span>
          {unplotted > 0 && <span>{t("{n} unranked not shown", { n: unplotted })}</span>}
        </p>
      </div>

      <ul className="grid gap-1.5 text-xs sm:grid-cols-2">
        {zones.map(({ zone, text }) => (
          <li key={zone} className={cn("flex justify-between rounded-md border px-3 py-1.5", zone === "sweet" ? "border-good/30 bg-good-soft text-foreground" : "border-border text-muted")}>
            <span>{text}</span>
            <span className="tabular-nums text-foreground">{counts[zone]}</span>
          </li>
        ))}
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => setWeights({ ...DEFAULT_WEIGHTS })} className="text-muted">{t("Reset weights")}</Button>
        {pile.length > 0 && (
          <Button variant="secondary" size="sm" onClick={() => onSkipPile(pile)}>
            {t("Skip the {n} in the skip pile", { n: pile.length })}
          </Button>
        )}
        {!picked && <span className="text-xs text-muted">{t("Pick a dot to see the role.")}</span>}
      </div>
    </div>
  );
}
