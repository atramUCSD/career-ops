"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, ExternalLink, Loader2, Plus, RefreshCw, Search, Square, Star } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Select, Textarea } from "@/components/ui/field";
import { CompanyLogo } from "@/components/company-logo";
import { CostBadge } from "@/components/cost/cost-badge";
import { cn } from "@/lib/cn";
import { postNdjsonXhr } from "@/lib/post-ndjson-xhr.mjs";
import { resolveCliId } from "@/lib/saved-cli";
import {
  compositeScore,
  DEFAULT_WEIGHTS,
  effectiveRatings,
  toCsv,
  type CompanyRow,
  type EffectiveRatings,
  type IntelFile,
  type IntelRecord,
  type RatingKey,
  type UserEdits,
  type Weights,
} from "@/lib/company-intel.mjs";
import { CompaniesMap } from "./companies-map";
import { CompaniesAsk, toolLabel } from "./companies-ask";

const MAX_PARALLEL = 2;
const CONFIRM_ABOVE = 3;
const RATINGS: { key: RatingKey; label: string; short: string }[] = [
  { key: "roleFit", label: "Role fit", short: "Role fit" },
  { key: "interest", label: "Interest", short: "Interest" },
  { key: "comp", label: "Compensation", short: "Comp" },
];
const SCOPES = [
  { id: "board", label: "Your board", test: (r: CompanyRow) => r.board },
  { id: "tracker", label: "Tracker", test: (r: CompanyRow) => r.inTracker > 0 },
  { id: "inbox", label: "Inbox", test: (r: CompanyRow) => r.openRoles > 0 },
  { id: "watched", label: "Watched", test: (r: CompanyRow) => r.watched },
  { id: "all", label: "All", test: () => true },
] as const;
type ScopeId = (typeof SCOPES)[number]["id"];
type SortKey = "name" | "score" | "openRoles" | RatingKey;
type Sort = { key: SortKey; dir: 1 | -1 } | null;
type Research = { state: "queued" | "running" | "done" | "error"; msg?: string };
type ResearchEvent = { type?: string; label?: string; name?: string; record?: IntelRecord; msg?: string };
type Scored = { row: CompanyRow; eff: EffectiveRatings; score: number | null };

function sortValue({ row, eff, score }: Scored, key: SortKey): string | number | null {
  if (key === "name") return row.name.toLowerCase();
  if (key === "score") return score;
  if (key === "openRoles") return row.openRoles + row.inTracker;
  return eff[key]?.value ?? null;
}

export function CompaniesView({
  rows: initialRows,
  weights: initialWeights,
  storeError,
}: {
  rows: CompanyRow[];
  weights: Weights;
  storeError?: string | null;
}) {
  const router = useRouter();
  const [rows, setRows] = useState(initialRows);
  const [research, setResearch] = useState<Record<string, Research>>({});
  const [syncedFrom, setSyncedFrom] = useState(initialRows);
  // A router.refresh() (after adding companies) hands down fresh rows from the server.
  if (syncedFrom !== initialRows) {
    setSyncedFrom(initialRows);
    // The server may have read the store just before a research run saved: keep
    // this session's newer record, which no later event would bring back.
    setRows((local) => {
      const mine = new Map(local.map((r) => [r.key, r.intel]));
      return initialRows.map((r) => {
        const intel = research[r.key]?.state === "done" ? mine.get(r.key) : null;
        return intel && intel.researchedAt > (r.intel?.researchedAt ?? "") ? { ...r, intel } : r;
      });
    });
  }
  const [weights, setWeights] = useState<Weights>({ ...DEFAULT_WEIGHTS, ...initialWeights });
  const [scope, setScope] = useState<ScopeId>("board");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<string | null>(null);
  const [notices, setNotices] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [noCli, setNoCli] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addText, setAddText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const patchRow = (key: string, fn: (r: CompanyRow) => CompanyRow) => setRows((rs) => rs.map((r) => (r.key === key ? fn(r) : r)));

  const post = async (body: object): Promise<IntelFile | null> => {
    setError("");
    try {
      const res = await fetch("/api/companies", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = (await res.json().catch(() => ({}))) as { store?: IntelFile; error?: string };
      if (res.ok && data.store) return data.store;
      setError(data.error || `Could not save (HTTP ${res.status}).`);
    } catch {
      setError("Could not reach the server. The change was not saved.");
    }
    return null;
  };

  const edit = async (row: CompanyRow, patch: UserEdits) => {
    patchRow(row.key, (r) => ({ ...r, user: { ...r.user, ...patch }, board: patch.board ?? r.board }));
    const store = await post({ op: "edit", key: row.key, name: row.name, patch });
    if (!store) return router.refresh();
    const user = store.companies[row.key]?.user ?? {};
    patchRow(row.key, (r) => ({ ...r, user, board: user.board === true }));
  };

  const forget = async (row: CompanyRow) => {
    if (await post({ op: "forget", key: row.key })) patchRow(row.key, (r) => ({ ...r, intel: null }));
  };

  const addCompanies = async () => {
    const names = addText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 100);
    if (!names.length) return;
    setBusy(true);
    const store = await post({ op: "add", names });
    setBusy(false);
    if (!store) return;
    setAddText("");
    setAdding(false);
    setScope("board");
    router.refresh();
  };

  // Weights save 500 ms after the last slider move; the score updates live meanwhile.
  const savedWeights = useRef(JSON.stringify({ ...DEFAULT_WEIGHTS, ...initialWeights }));
  const latestWeights = useRef(weights);
  useEffect(() => {
    latestWeights.current = weights;
    const json = JSON.stringify(weights);
    if (json === savedWeights.current) return;
    const timer = setTimeout(() => {
      void post({ op: "weights", weights }).then((store) => {
        if (store) savedWeights.current = json;
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [weights]);
  // Leaving inside the debounce window would drop the last slider move; keepalive
  // lets the request outlive the page.
  useEffect(
    () => () => {
      if (JSON.stringify(latestWeights.current) === savedWeights.current) return;
      void fetch("/api/companies", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "weights", weights: latestWeights.current }),
      }).catch(() => {});
    },
    [],
  );

  // Research queue: one company per request, at most MAX_PARALLEL in flight.
  // One AbortController per batch: Stop and leaving the page abort it, and the
  // route's cancel() then kills the CLI. XHR is not aborted by the router, so
  // without this the queue would keep starting paid runs after an unmount.
  const queue = useRef<{ key: string; signal: AbortSignal }[]>([]);
  const active = useRef(new Set<string>());
  const inFlight = useRef(0);
  const batch = useRef<AbortController | null>(null);
  const cliId = useRef<string | null>(null);
  const setStatus = (key: string, s: Research) => setResearch((m) => ({ ...m, [key]: s }));
  const clearStatus = (keys: Set<string>) => setResearch((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !keys.has(k))));

  useEffect(
    () => () => {
      queue.current = [];
      batch.current?.abort();
    },
    [],
  );

  const runOne = async ({ key, signal }: { key: string; signal: AbortSignal }) => {
    setStatus(key, { state: "running", msg: "Starting…" });
    let saved = false;
    let failed = "";
    try {
      const { status, errorBody } = await postNdjsonXhr("/api/companies/research", { key, cliId: cliId.current }, (raw) => {
        const ev = raw as ResearchEvent;
        // Status lines are the fencing and CLI-substitution notices: page-level and
        // kept, never in the row's one truncated slot that the next event replaces.
        if (ev.type === "status" && ev.label) {
          const label = ev.label;
          setNotices((n) => (n.includes(label) ? n : [...n, label]));
        } else if (ev.type === "tool") setStatus(key, { state: "running", msg: toolLabel(ev.name) });
        else if (ev.type === "saved" && ev.record) {
          saved = true;
          const record = ev.record;
          patchRow(key, (r) => ({ ...r, intel: record }));
        } else if (ev.type === "error") failed = ev.msg || "The research failed";
      }, signal);
      if (status >= 400) failed = (errorBody as { error?: string } | null)?.error || `HTTP ${status}`;
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return clearStatus(new Set([key]));
      failed = "Connection lost";
    }
    setStatus(key, failed ? { state: "error", msg: failed } : saved ? { state: "done" } : { state: "error", msg: "The research ended without a result" });
  };

  const pump = () => {
    while (inFlight.current < MAX_PARALLEL && queue.current.length) {
      const job = queue.current.shift()!;
      inFlight.current++;
      void runOne(job).finally(() => {
        inFlight.current--;
        active.current.delete(job.key);
        pump();
      });
    }
  };

  const startResearch = async (targets: CompanyRow[]) => {
    setConfirming(false);
    // The page shows the store error; research would spend tokens on a result it cannot save.
    if (storeError) return setError("Research is off until the company research file above is fixed.");
    const id = await resolveCliId();
    setNoCli(!id);
    if (!id) return;
    cliId.current = id;
    batch.current ??= new AbortController();
    const { signal } = batch.current;
    for (const { key } of targets) {
      if (active.current.has(key)) continue;
      active.current.add(key);
      queue.current.push({ key, signal });
      setStatus(key, { state: "queued" });
    }
    pump();
  };

  const stopResearch = () => {
    const dropped = new Set(queue.current.map((j) => j.key));
    for (const key of dropped) active.current.delete(key);
    queue.current = [];
    batch.current?.abort();
    batch.current = null;
    clearStatus(dropped);
  };

  const tally = useMemo(() => {
    const t = { queued: 0, running: 0, done: 0, error: 0 };
    for (const s of Object.values(research)) t[s.state]++;
    return t;
  }, [research]);
  const pending = tally.queued + tally.running;

  const scored = useMemo<Scored[]>(
    () => rows.map((row) => {
      const eff = effectiveRatings(row.intel, row.user);
      return { row, eff, score: compositeScore(eff, weights) };
    }),
    [rows, weights],
  );
  const counts = useMemo(() => Object.fromEntries(SCOPES.map((s) => [s.id, rows.filter(s.test).length])) as Record<ScopeId, number>, [rows]);
  const visible = useMemo(() => {
    const test = SCOPES.find((s) => s.id === scope)!.test;
    const q = query.trim().toLowerCase();
    const list = scored.filter(({ row }) => test(row) && (!q || `${row.name} ${row.intel?.industry ?? ""}`.toLowerCase().includes(q)));
    if (!sort) return list;
    return [...list].sort((a, b) => {
      const av = sortValue(a, sort.key), bv = sortValue(b, sort.key);
      if (av == null || bv == null) return av == null ? (bv == null ? 0 : 1) : -1; // nulls last either way
      return (typeof av === "string" ? av.localeCompare(String(bv)) : av - Number(bv)) * sort.dir;
    });
  }, [scored, scope, query, sort]);
  const visibleRows = useMemo(() => visible.map((v) => v.row), [visible]);

  const onSort = (key: SortKey) =>
    setSort((s) => (s?.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "name" ? 1 : -1 }));
  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const allSelected = visible.length > 0 && visible.every(({ row }) => selected.has(row.key));
  // Only what is on screen: a selection hidden by the scope or search must not spend tokens.
  const selectedRows = visibleRows.filter((r) => selected.has(r.key));
  const researchSelected = () => {
    if (selectedRows.length > CONFIRM_ABOVE && !confirming) return setConfirming(true);
    void startResearch(selectedRows);
    setSelected(new Set());
  };

  const exportCsv = () => {
    // The BOM makes Excel read the file as UTF-8.
    const url = URL.createObjectURL(new Blob(["﻿", toCsv(visibleRows, weights)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `companies-${new Date().toLocaleDateString("en-CA")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const selectFromMap = (key: string) => {
    setExpanded(key);
    requestAnimationFrame(() => {
      const tr = document.querySelector<HTMLElement>(`[data-company-key="${CSS.escape(key)}"]`);
      // Focus follows the view, so Tab continues from the opened row and not from an off-screen bubble.
      tr?.querySelector<HTMLElement>("button[aria-expanded]")?.focus({ preventScroll: true });
      tr?.scrollIntoView({ block: "center" });
    });
  };

  const columns: { label: string; sort?: SortKey; title?: string }[] = [
    { label: "Score", sort: "score", title: "Weighted mean of the known ratings, 0–100" },
    ...RATINGS.map((r) => ({ label: r.short, sort: r.key })),
    { label: "Open roles", sort: "openRoles", title: "Inbox roles, then tracker rows" },
    { label: "Industry" },
    { label: "# Employees" },
    { label: "HQ" },
    { label: "Funding" },
    { label: "Public/Private" },
    { label: "Competitors" },
    { label: "Founded" },
    { label: "Researched" },
  ];

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Which companies" className="flex flex-wrap gap-1.5">
            {SCOPES.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={scope === s.id}
                onClick={() => setScope(s.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors duration-150 ease-out focus-ring max-sm:min-h-11",
                  scope === s.id ? "border-brand/40 bg-brand-soft text-foreground" : "border-border text-muted hover:text-foreground",
                )}
              >
                {s.label} <span className="tabular-nums text-muted">· {counts[s.id]}</span>
              </button>
            ))}
          </div>
          <div className="relative w-full sm:ml-auto sm:w-56">
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" />
            <Input aria-label="Search companies" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search company or industry…" className="pl-9" />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => setAdding((v) => !v)} aria-expanded={adding}>
            <Plus aria-hidden className="size-3.5" /> Add companies
          </Button>
          <Button size="sm" disabled={selectedRows.length === 0} onClick={researchSelected}>
            Research selected ({selectedRows.length})
          </Button>
          <CostBadge kind="spend" size="xs" />
          <Button variant="ghost" size="sm" onClick={exportCsv} disabled={visible.length === 0}>
            <Download aria-hidden className="size-3.5" /> Export CSV
          </Button>
        </div>

        {(pending > 0 || tally.error > 0 || tally.done > 0) && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
            {pending > 0 && <Loader2 aria-hidden className="size-3.5 motion-safe:animate-spin" />}
            <span role="status">
              {[
                tally.running && `${tally.running} researching`,
                tally.queued && `${tally.queued} queued`,
                tally.done && `${tally.done} saved`,
                tally.error && `${tally.error} failed (see Researched, the last column)`,
              ].filter(Boolean).join(" · ")}
            </span>
            {pending > 0 && (
              <Button variant="secondary" size="sm" onClick={stopResearch}>
                <Square aria-hidden className="size-3.5" /> Stop research
              </Button>
            )}
          </div>
        )}
        {notices.length > 0 && (
          <Card tone="warn" inset role="status">
            <div className="space-y-1 text-sm text-foreground">
              {notices.map((n) => <p key={n}>{n}</p>)}
            </div>
          </Card>
        )}
        {confirming && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-brand/30 bg-brand-soft px-3 py-2 text-sm">
            <span className="text-foreground">
              Research {selectedRows.length} companies with your AI CLI? Each run does a short web search and spends tokens.
            </span>
            <Button size="sm" onClick={researchSelected}>Research {selectedRows.length}</Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} className="text-muted">Cancel</Button>
          </div>
        )}
        {noCli && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
            Pick an AI CLI in Config first.
            <Link href="/config" className={buttonVariants({ variant: "soft", size: "sm" })}>Open Config</Link>
          </p>
        )}
        {adding && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void addCompanies();
            }}
            className="max-w-md space-y-2"
          >
            <Textarea label="Company names, one per line" value={addText} onChange={(e) => setAddText(e.target.value)} className="min-h-24" />
            <div className="flex gap-2">
              <Button type="submit" size="sm" loading={busy} disabled={!addText.trim()}>Add to your board</Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)} className="text-muted">Cancel</Button>
            </div>
          </form>
        )}
        {error && <p role="alert" className="text-sm text-bad-text">{error}</p>}

        <div className="grid items-end gap-x-4 gap-y-2 sm:grid-cols-[repeat(3,minmax(0,11rem))_1fr]">
          {RATINGS.map(({ key, label }) => (
            <label key={key} className="text-xs text-muted">
              <span className="flex justify-between"><span>{label} weight</span><span className="tabular-nums text-foreground">{weights[key]}</span></span>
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
          <p className="text-xs text-muted">Score = weighted mean of the known ratings, 0–100</p>
        </div>
      </div>

      {visible.length === 0 ? (
        <Card className="border-dashed px-6 py-12 text-center">
          {scope === "board" && counts.board === 0 && !query.trim() ? (
            <>
              <h2 className="font-display text-lg text-foreground">Your board is empty</h2>
              <p className="mx-auto mt-1 max-w-md text-sm text-muted">Star companies or add them by name to build your board.</p>
              {counts.tracker > 0 && (
                <Button variant="secondary" size="sm" className="mt-4" onClick={() => setScope("tracker")}>
                  Show the {counts.tracker} tracker companies
                </Button>
              )}
            </>
          ) : (
            <h2 className="font-display text-lg text-foreground">No companies match</h2>
          )}
        </Card>
      ) : (
        <div>
          <p className="mb-2 text-xs text-muted">
            Industry through Founded come from a web search, unverified. A rating marked AI is a suggestion; pick a value to set your own.
          </p>
          {/* Scroll padding the width of the sticky name column, so a cell scrolled into view by focus is not left under it. */}
          <div className="overflow-x-auto scroll-pl-[17.5rem] rounded-xl border border-border max-sm:scroll-pl-[13.5rem]">
            <table className="w-full text-sm">
              <thead className="bg-surface/60 text-left text-xs eyebrow text-faint">
                <tr>
                  <th aria-sort={ariaSort(sort, "name")} className="sticky left-0 z-10 bg-surface px-3 py-2 font-medium shadow-[10px_0_12px_-10px_var(--shadow-deep)]">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        onChange={() => setSelected(allSelected ? new Set() : new Set(visible.map(({ row }) => row.key)))}
                        aria-label="Select every company shown"
                        className="size-4 accent-brand focus-ring"
                      />
                      <SortButton label="Company" k="name" sort={sort} onSort={onSort} />
                    </div>
                  </th>
                  {columns.map((c) => (
                    <th key={c.label} aria-sort={c.sort ? ariaSort(sort, c.sort) : undefined} title={c.title} className="whitespace-nowrap px-3 py-2 font-medium">
                      {c.sort ? <SortButton label={c.label} k={c.sort} sort={sort} onSort={onSort} /> : c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {visible.map(({ row, eff, score }) => (
                  <CompanyTableRow
                    key={row.key}
                    row={row}
                    eff={eff}
                    score={score}
                    colSpan={columns.length + 1}
                    selected={selected.has(row.key)}
                    open={expanded === row.key}
                    research={research[row.key]}
                    onToggleSelect={() => toggle(row.key)}
                    onToggleOpen={() => setExpanded((k) => (k === row.key ? null : row.key))}
                    onEdit={(patch) => void edit(row, patch)}
                    onResearch={() => void startResearch([row])}
                    onForget={() => void forget(row)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid gap-4 xl:grid-cols-2">
        <CompaniesMap rows={visibleRows} weights={weights} selected={expanded} onSelect={selectFromMap} />
        <CompaniesAsk keys={visibleRows.map((r) => r.key)} names={visibleRows.map((r) => r.name)} />
      </div>
    </div>
  );
}

function ariaSort(sort: Sort, key: SortKey) {
  return sort?.key === key ? (sort.dir === 1 ? "ascending" : "descending") : "none";
}

function SortButton({ label, k, sort, onSort }: { label: string; k: SortKey; sort: Sort; onSort: (k: SortKey) => void }) {
  const active = sort?.key === k;
  return (
    <button
      type="button"
      onClick={() => onSort(k)}
      className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md eyebrow focus-ring-inset transition-colors duration-150 ease-out hover:text-foreground"
    >
      {label}
      <span aria-hidden="true" className={cn(!active && "text-faint")}>{active ? (sort.dir === 1 ? "▲" : "▼") : "⇅"}</span>
    </button>
  );
}

function TextCell({ value, width = "max-w-36" }: { value: string | undefined; width?: string }) {
  return (
    <td className="px-3 py-2">
      {value ? <span className={cn("block truncate", width)} title={value}>{value}</span> : <span className="text-faint">—</span>}
    </td>
  );
}

function CompanyTableRow({
  row,
  eff,
  score,
  colSpan,
  selected,
  open,
  research,
  onToggleSelect,
  onToggleOpen,
  onEdit,
  onResearch,
  onForget,
}: {
  row: CompanyRow;
  eff: EffectiveRatings;
  score: number | null;
  colSpan: number;
  selected: boolean;
  open: boolean;
  research: Research | undefined;
  onToggleSelect: () => void;
  onToggleOpen: () => void;
  onEdit: (patch: UserEdits) => void;
  onResearch: () => void;
  onForget: () => void;
}) {
  const i = row.intel;
  const working = research?.state === "queued" || research?.state === "running";
  return (
    <>
      <tr data-company-key={row.key} className="transition-colors duration-150 ease-out hover:bg-surface-hover">
        <td className="sticky left-0 z-10 bg-background px-3 py-2 shadow-[10px_0_12px_-10px_var(--shadow-deep)]">
          <div className="flex items-center gap-2">
            <label className="-m-1 grid shrink-0 place-items-center p-1 max-sm:min-h-11">
              <input type="checkbox" checked={selected} onChange={onToggleSelect} aria-label={`Select ${row.name}`} className="size-4 accent-brand focus-ring" />
            </label>
            <button
              type="button"
              aria-pressed={row.board}
              aria-label={row.board ? `Remove ${row.name} from your board` : `Add ${row.name} to your board`}
              title={row.board ? "On your board" : "Add to your board"}
              onClick={() => onEdit({ board: !row.board })}
              className="grid shrink-0 place-items-center rounded-md p-0.5 focus-ring max-sm:min-h-11"
            >
              <Star aria-hidden className={cn("size-4", row.board ? "fill-current text-brand-text" : "text-faint hover:text-foreground")} />
            </button>
            <CompanyLogo name={row.name} size={20} />
            <button
              type="button"
              aria-expanded={open}
              onClick={onToggleOpen}
              title={row.name}
              className="max-w-28 truncate rounded-md text-left font-medium focus-ring transition-colors duration-150 ease-out hover:text-brand-text sm:max-w-44"
            >
              {row.name}
            </button>
          </div>
        </td>
        <td className="px-3 py-2 font-medium tabular-nums">{score ?? <span className="font-normal text-faint">—</span>}</td>
        {RATINGS.map(({ key, label }) => {
          const mine = row.user[key];
          const ai = key === "interest" ? null : (i?.ai[key] ?? null);
          const own = typeof mine === "number";
          return (
            <td key={key} className="px-3 py-2">
              <Select
                size="sm"
                aria-label={`${label} for ${row.name}`}
                title={ai ? `AI suggests ${ai.score}: ${ai.why || "no reason given"}` : undefined}
                value={own ? String(mine) : ""}
                onChange={(e) => onEdit({ [key]: e.target.value ? Number(e.target.value) : null })}
                className={cn("w-16", own ? "font-medium text-foreground" : "text-muted")}
              >
                <option value="">{eff[key]?.from === "ai" ? `AI ${eff[key]!.value}` : "—"}</option>
                {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
              </Select>
            </td>
          );
        })}
        <td className="whitespace-nowrap px-3 py-2 tabular-nums">
          {row.openRoles}
          {row.inTracker > 0 && (
            <span className="ml-1.5 text-xs text-muted" title={row.statuses.join(", ")}>
              · {row.inTracker} tracked{row.statuses[0] ? ` · ${row.statuses[0]}` : ""}
            </span>
          )}
        </td>
        <TextCell value={i?.industry} />
        <TextCell value={i?.employees} width="max-w-28" />
        <TextCell value={i?.hq} />
        <TextCell value={i?.funding} />
        <TextCell value={i?.ownership === "public" ? "Public" : i?.ownership === "private" ? "Private" : ""} />
        <TextCell value={i?.competitors.join(", ")} width="max-w-44" />
        <TextCell value={i?.founded} width="max-w-20" />
        <td className="whitespace-nowrap px-3 py-2">
          {working ? (
            <span className="inline-flex max-w-44 items-center gap-1.5 text-xs text-muted" title={research?.msg}>
              {research?.state === "running" && <Loader2 aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />}
              <span className="truncate">{research?.state === "queued" ? "Queued" : research?.msg || "Researching…"}</span>
            </span>
          ) : research?.state === "error" ? (
            <span className="inline-flex items-center gap-1.5">
              <span role="alert" className="block max-w-36 truncate text-xs text-bad-text" title={research.msg}>{research.msg}</span>
              <Button variant="ghost" size="sm" onClick={onResearch}>Retry</Button>
            </span>
          ) : i ? (
            <span className="inline-flex items-center gap-1">
              <span className="text-xs tabular-nums text-muted" title={`From a web search with ${i.cli || "your AI CLI"}, unverified`}>{i.researchedAt.slice(0, 10)}</span>
              <Button variant="ghost" size="icon-sm" onClick={onResearch} aria-label={`Research ${row.name} again`} title="Research again (uses tokens)" className="text-muted">
                <RefreshCw aria-hidden className="size-3.5" />
              </Button>
            </span>
          ) : (
            <Button variant="secondary" size="sm" onClick={onResearch} title="Short web search with your AI CLI (uses tokens)">Research</Button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="bg-surface/30">
          <td colSpan={colSpan} className="px-3 py-3">
            <Details row={row} onEdit={onEdit} onForget={onForget} />
          </td>
        </tr>
      )}
    </>
  );
}

function ExtLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-md text-brand-text underline-offset-2 focus-ring hover:underline">
      {children}
      <ExternalLink aria-hidden className="size-3 shrink-0" />
    </a>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="eyebrow text-2xs font-semibold text-muted">{label}</dt>
      <dd className="mt-0.5 text-foreground">{children}</dd>
    </div>
  );
}

function Details({ row, onEdit, onForget }: { row: CompanyRow; onEdit: (patch: UserEdits) => void; onForget: () => void }) {
  const i = row.intel;
  const why = i ? RATINGS.flatMap(({ key, label }) => (key === "interest" || !i.ai[key] ? [] : [{ label, ...i.ai[key]! }])) : [];
  const locations = i?.locations || row.locations.join(", ");
  return (
    // Sticky so the panel stays in view while the wide table scrolls sideways on a phone.
    <div className="sticky left-3 max-w-[calc(100vw-4rem)] space-y-4 text-sm sm:max-w-5xl">
      {i ? (
        <>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
            {(i.website || i.linkedin) && (
              <Fact label="Links">
                <span className="flex flex-wrap gap-3">
                  {i.website && <ExtLink href={i.website}>Website</ExtLink>}
                  {i.linkedin && <ExtLink href={i.linkedin}>LinkedIn</ExtLink>}
                </span>
              </Fact>
            )}
            {locations && <Fact label="Locations">{locations}</Fact>}
            {i.ceo && <Fact label="CEO">{i.ceo}</Fact>}
            {i.customers && <Fact label="Customers/Partners">{i.customers}</Fact>}
            {i.coreValues && <Fact label="Core values">{i.coreValues}</Fact>}
            {i.coreProducts && <Fact label="Core products">{i.coreProducts}</Fact>}
          </dl>
          {i.news.length > 0 && (
            <div>
              <h3 className="eyebrow text-2xs font-semibold text-muted">Recent news</h3>
              <ul className="mt-1 space-y-1">
                {i.news.map((n, k) => (
                  <li key={k} className="flex gap-2">
                    {n.date && <span className="shrink-0 tabular-nums text-muted">{n.date}</span>}
                    {n.url ? <ExtLink href={n.url}>{n.headline}</ExtLink> : <span>{n.headline}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {why.length > 0 && (
            <ul className="space-y-1">
              {why.map((w) => (
                <li key={w.label} className="text-muted">
                  <span className="font-medium text-foreground">AI {w.label.toLowerCase()} {w.score}:</span> {w.why || "no reason given"}
                </li>
              ))}
            </ul>
          )}
          {i.sources.length > 0 && (
            <div>
              <h3 className="eyebrow text-2xs font-semibold text-muted">Sources</h3>
              <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                {i.sources.map((s) => (
                  <li key={s.url}><ExtLink href={s.url}>{s.title || new URL(s.url).hostname}</ExtLink></li>
                ))}
              </ul>
            </div>
          )}
          <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
            Researched {i.researchedAt.slice(0, 10)}{i.cli ? ` with ${i.cli}` : ""} · from a web search, unverified
            <Button variant="danger-ghost" size="sm" onClick={onForget}>Forget research</Button>
          </p>
        </>
      ) : (
        <p className="text-muted">
          Not researched yet. Research runs a short web search with your AI CLI and fills these columns.
          {locations && ` Posting locations: ${locations}.`}
        </p>
      )}

      {row.jobs.length > 0 && (
        <div>
          <h3 className="eyebrow text-2xs font-semibold text-muted">Jobs</h3>
          <ul className="mt-1 space-y-1">
            {row.jobs.map((j, k) => (
              <li key={j.url || k}>{j.url ? <ExtLink href={j.url}>{j.role || j.url}</ExtLink> : j.role}</li>
            ))}
          </ul>
        </div>
      )}

      <Textarea
        key={row.key}
        label="Your notes"
        defaultValue={row.user.notes ?? ""}
        maxLength={1000}
        onBlur={(e) => {
          if (e.target.value.trim() !== (row.user.notes ?? "")) onEdit({ notes: e.target.value });
        }}
        className="min-h-16 max-w-xl"
      />
    </div>
  );
}
