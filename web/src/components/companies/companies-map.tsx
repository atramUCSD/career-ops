"use client";

import { useMemo, useRef, useState } from "react";
import { MAP_AXES, mapScale, type CompanyRow, type MapAxis, type Weights } from "@/lib/company-intel.mjs";
import { median } from "@/lib/inbox-matrix.mjs";
import { Select } from "@/components/ui/field";
import { cn } from "@/lib/cn";

type AxisId = MapAxis["id"];
const W = 640, H = 400, L = 48, R = 24, T = 20, B = 40;
const OWNERSHIP_FILL = { public: "fill-info", private: "fill-good", "": "fill-faint" } as const;
const compact = new Intl.NumberFormat("en", { notation: "compact" });
// Vogel's sunflower angle: successive members of a tied group never line up.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const axisById = (id: AxisId) => MAP_AXES.find((a) => a.id === id)!;

export function CompaniesMap({
  rows,
  weights,
  selected,
  onSelect,
}: {
  rows: CompanyRow[];
  weights: Weights;
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  // Ratings start mostly empty; until half the rows carry both, the score by open roles view says more.
  const [xId, setXId] = useState<AxisId>(() => {
    const rated = rows.filter((r) => axisById("roleFit").get(r) != null && axisById("interest").get(r) != null).length;
    return rated * 2 >= rows.length && rated > 0 ? "roleFit" : "score";
  });
  const [yId, setYId] = useState<AxisId>(() => (xId === "roleFit" ? "interest" : "openRoles"));
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const xAxis = axisById(xId), yAxis = axisById(yId);

  const plot = useMemo(() => {
    const points = rows.flatMap((row) => {
      const x = xAxis.get(row, weights), y = yAxis.get(row, weights);
      return x == null || y == null ? [] : [{ row, x, y }];
    });
    if (!points.length) return null;
    const sx = mapScale(xAxis, points.map((p) => p.x), L, W - R);
    const sy = mapScale(yAxis, points.map((p) => p.y), H - B, T);
    const maxOpen = Math.max(...points.map((p) => p.row.openRoles));
    // Area tracks open roles: radius grows with the square root, 6 to 22px.
    const radius = (n: number) => (maxOpen > 0 ? Math.max(6, 22 * Math.sqrt(n / maxOpen)) : 6);

    // Ratings are whole numbers, so ties are the norm. Each tied group spreads on a
    // spiral within 0.3 of a tick gap (nearer its own value than the next) and
    // carries one label, "Acme +3", so names never print over each other.
    const groups = new Map<string, typeof points>();
    for (const p of points) {
      const k = `${p.x}|${p.y}`;
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    const rx = Math.min(0.3 * sx.gap, 40), ry = Math.min(0.3 * sy.gap, 40);
    const placed = [...groups.values()].flatMap((members) => {
      members.sort((a, b) => b.row.openRoles - a.row.openRoles || a.row.key.localeCompare(b.row.key));
      const n = members.length;
      return members.map((p, i) => {
        const d = n === 1 ? 0 : Math.sqrt((i + 0.5) / n), t = i * GOLDEN_ANGLE;
        return {
          ...p,
          px: sx.at(p.x) + rx * d * Math.cos(t),
          py: sy.at(p.y) + ry * d * Math.sin(t),
          r: radius(p.row.openRoles),
          tag: i > 0 ? null : n > 1 ? `${p.row.name} +${n - 1}` : p.row.name,
        };
      });
    });
    return {
      sx,
      sy,
      medX: sx.at(median(points.map((p) => p.x)) ?? 0),
      medY: sy.at(median(points.map((p) => p.y)) ?? 0),
      points: placed,
    };
  }, [rows, weights, xAxis, yAxis]);

  const missing = rows.length - (plot?.points.length ?? 0);
  const labelAll = (plot?.points.length ?? 0) <= 12;
  const plotted = (k: string | null) => !!k && !!plot?.points.some((p) => p.row.key === k);
  // One tab stop for the whole map (roving tabindex); arrow keys move between bubbles.
  const tabKey = plotted(focusKey) ? focusKey : plotted(selected) ? selected : (plot?.points[0]?.row.key ?? null);
  // The selected bubble paints last, so no neighbour covers it or its label.
  const ordered = plot ? [...plot.points.filter((p) => p.row.key !== selected), ...plot.points.filter((p) => p.row.key === selected)] : [];

  const move = (from: string, along: "px" | "py", dir: 1 | -1) => {
    if (!plot) return;
    const order = [...plot.points].sort((a, b) => a[along] - b[along] || a.row.key.localeCompare(b.row.key));
    const next = order[order.findIndex((p) => p.row.key === from) + dir];
    if (!next) return;
    setFocusKey(next.row.key);
    svgRef.current?.querySelector<SVGGElement>(`[data-key="${CSS.escape(next.row.key)}"]`)?.focus();
  };

  return (
    <section className="frost rounded-xl p-4" aria-labelledby="companies-map-title">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <h2 id="companies-map-title" className="eyebrow text-xs font-semibold text-muted">Positioning map</h2>
        <div className="flex items-end gap-2">
          <Select size="sm" aria-label="Across" value={xId} onChange={(e) => setXId(e.target.value as AxisId)}>
            {MAP_AXES.map((a) => <option key={a.id} value={a.id}>{`Across: ${a.label}`}</option>)}
          </Select>
          <Select size="sm" aria-label="Up" value={yId} onChange={(e) => setYId(e.target.value as AxisId)}>
            {MAP_AXES.map((a) => <option key={a.id} value={a.id}>{`Up: ${a.label}`}</option>)}
          </Select>
        </div>
      </div>

      {plot ? (
        // Text is sized in viewBox units and shrinks with the SVG: below sm the plot keeps a
        // readable minimum width and scrolls sideways instead.
        <div className="overflow-x-auto">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            className="w-full max-sm:min-w-140"
            role="group"
            aria-label={`Companies by ${xAxis.label} across and ${yAxis.label} up. Arrow keys move between companies.`}
          >
            {plot.sx.ticks.map((v) => (
              <g key={`x${v}`}>
                <line x1={plot.sx.at(v)} x2={plot.sx.at(v)} y1={T} y2={H - B} className="stroke-border opacity-50" />
                <text x={plot.sx.at(v)} y={H - B + 16} textAnchor="middle" className="fill-muted text-xs">{plot.sx.label(v)}</text>
              </g>
            ))}
            {plot.sy.ticks.map((v) => (
              <g key={`y${v}`}>
                <line x1={L} x2={W - R} y1={plot.sy.at(v)} y2={plot.sy.at(v)} className="stroke-border opacity-50" />
                <text x={L - 8} y={plot.sy.at(v) + 4} textAnchor="end" className="fill-muted text-xs">{plot.sy.label(v)}</text>
              </g>
            ))}
            <line x1={plot.medX} x2={plot.medX} y1={T} y2={H - B} strokeDasharray="4 4" className="stroke-muted" />
            <line x1={L} x2={W - R} y1={plot.medY} y2={plot.medY} strokeDasharray="4 4" className="stroke-muted" />
            <text x={(L + W - R) / 2} y={H - 4} textAnchor="middle" className="fill-muted text-xs">{`${xAxis.label} →`}</text>
            {ordered.map(({ row, x, y, px, py, r, tag }) => {
              const on = selected === row.key;
              const always = labelAll && tag;
              const name = `${row.name}: ${xAxis.label} ${xAxis.log ? compact.format(x) : x}, ${yAxis.label} ${yAxis.log ? compact.format(y) : y}, ${row.openRoles} open ${row.openRoles === 1 ? "role" : "roles"}`;
              return (
                <g
                  key={row.key}
                  data-key={row.key}
                  role="button"
                  tabIndex={row.key === tabKey ? 0 : -1}
                  aria-label={name}
                  aria-pressed={on}
                  onFocus={() => setFocusKey(row.key)}
                  onClick={() => onSelect(row.key)}
                  onKeyDown={(e) => {
                    const step = { ArrowRight: ["px", 1], ArrowLeft: ["px", -1], ArrowUp: ["py", -1], ArrowDown: ["py", 1] } as const;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(row.key);
                    } else if (e.key in step) {
                      e.preventDefault();
                      const [along, dir] = step[e.key as keyof typeof step];
                      move(row.key, along, dir);
                    }
                  }}
                  style={{ transform: `translate(${px}px, ${py}px)` }}
                  className="group cursor-pointer outline-none transition-transform duration-300 ease-in-out motion-reduce:transition-none"
                >
                  <title>{name}</title>
                  {/* Focus ring as its own shape: the fill stroke alone vanished on a same-colour fill. */}
                  <circle
                    r={r + 4}
                    strokeWidth={2}
                    className="pointer-events-none fill-none stroke-brand opacity-0 group-focus-visible:opacity-100 forced-colors:stroke-[CanvasText]"
                  />
                  <circle
                    r={r}
                    strokeWidth={2}
                    className={cn(OWNERSHIP_FILL[row.intel?.ownership ?? ""], "opacity-80", on ? "stroke-foreground" : "stroke-surface")}
                  />
                  <text
                    y={-r - 4}
                    textAnchor="middle"
                    className={cn(
                      "pointer-events-none fill-foreground text-xs",
                      !always && !on && "opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100",
                    )}
                  >
                    {always && !on ? tag : row.name}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      ) : (
        <p className="py-10 text-center text-sm text-muted">No company in view has data for both axes yet.</p>
      )}

      <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
        <span>{`Up: ${yAxis.label}`}</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-info" />Public</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-good" />Private</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-full bg-faint" />Unknown</span>
        <span>Size: open roles · Dashed lines: medians · +N: companies tied on both axes</span>
        {missing > 0 && <span>{`${missing} without data for these axes`}</span>}
      </p>
    </section>
  );
}
