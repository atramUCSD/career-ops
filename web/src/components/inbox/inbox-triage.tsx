"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion } from "motion/react";
import { Bookmark, BookmarkCheck, ChevronLeft, ChevronRight, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { listItem } from "@/components/ui/motion";
import { evaluationGateForJob } from "@/lib/job-gate.mjs";
import { evaluationNeedsReview } from "@/lib/job-gate.mjs";
import { useJobs } from "@/components/jobs/job-store";
import type { AwaitingAge, InboxJob, TriageProfile } from "@/lib/career-ops";
import type { AtsSource } from "@/lib/explore";
import { ATS_SOURCES } from "@/lib/explore";
import { daysSince, eligibilityFromLocation, seniorityFromTitle, sourceFromUrl, SENIORITY_ORDER, type Seniority } from "@/lib/inbox";
import { LinkedInPaste } from "@/components/linkedin-paste";
import { orderInbox } from "@/lib/core/inbox-rank.mjs";
import { cursorAfterRemoval, inboxCommand, moveCursor, selectionWithout, typingFromTarget } from "@/lib/inbox-keys.mjs";
import { canScoreInboxJob, inboxScoreTarget, skippableJobs } from "@/lib/inbox-score-target.mjs";
import { FacetChips } from "./facet-chips";
import { TriageRow, type RowScore } from "./triage-row";
import { InboxMatrix } from "./inbox-matrix";
import { characterizeBatch, ShortlistTray, type PrepProgress, type ShortItem } from "./shortlist-tray";
import { readSavedCliId, resolveCliId } from "@/lib/saved-cli";
import { cn } from "@/lib/cn";
import { estimateRunCost } from "@/lib/run-cost-estimate.mjs";
import { createInboxSkipActions, queueInboxSkip, reportSkipRejections, restoreSkippedUrls } from "@/lib/inbox-skip-client.mjs";
import { useEvaluationOptions } from "@/components/evaluation-options";
import { CONFIG_KEY, subscribeConfig } from "@/lib/config-events.mjs";
import { DEFAULT_INBOX_SORT, INBOX_SORT_STORAGE_KEY, readInboxSort, writeInboxSort } from "@/lib/inbox-sort-pref.mjs";
import { useT } from "@/components/i18n-provider";
import { bandCounts, fitBand } from "@/lib/inbox-bands.mjs";

// Legacy: the shortlist lived here before data/ui-state.json; read once to migrate.
const SHORTLIST_KEY = "career-ops:shortlist";
const HIDDEN_KEY = "career-ops:hidden";
const BATCH = 20;
// Reading window.localStorage itself throws when storage is blocked.
function browserStorage(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}
// Phones open the inbox in focus view (one posting at a time); wider screens get
// the list with the filters in a side rail. The List/Focus toggle overrides it.
const PHONE_QUERY = "(max-width: 639px)";
function subscribePhone(onChange: () => void) {
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}
type Band = ReturnType<typeof fitBand>;
const BAND_DOT: Record<Band, string> = { premier: "bg-good", strong: "bg-info", ordinary: "bg-faint", low: "bg-faint/50", unranked: "bg-faint/50" };
type UndoNotice = { label: string; fn: () => Promise<void>; busy?: boolean; error?: string };

// The inbox as a TRIAGE surface: Abundance → Triage → Shortlist → Opt-in Score.
// Default is the best 20 fits (never the full wall). Newest is a view toggle; "Make default" saves the choice per browser.
// Free facets + Save/Skip narrow the list. Only "Score shortlist" and "Prepare
// shortlist" spend tokens (both behind the tray's explicit confirm).
export function InboxTriage({
  inbox,
  ages = {},
  triage,
}: {
  inbox: InboxJob[];
  ages?: Record<string, AwaitingAge>;
  triage?: TriageProfile;
}) {
  const router = useRouter();
  // Stable references: the hooks below depend on them, and a fresh [] per render
  // would recompute every row on every render.
  const authorizedRegions = useMemo(() => triage?.authorizedRegions ?? [], [triage]);
  const targetSeniority = triage?.targetSeniority ?? null;
  const t = useT();
  const { jobs, ready: jobsReady, startJob } = useJobs();
  const { sections, setSections } = useEvaluationOptions();
  // Serialize skip/undo per URL so a fast Undo cannot lose the race to Skip.
  const skipChain = useRef(new Map<string, Promise<void>>());
  const undoRunning = useRef(new Set<UndoNotice["fn"]>());
  const restoreRunning = useRef(false);

  // facets
  const [within, setWithin] = useState<number | null>(null);
  const [sources, setSources] = useState<Set<AtsSource>>(() => new Set());
  const [seniorities, setSeniorities] = useState<Set<Seniority>>(() => new Set());
  const [locQ, setLocQ] = useState("");
  const [kw, setKw] = useState("");
  const [bandsOn, setBandsOn] = useState<Set<Band>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const isPhone = useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
  const [viewPick, setViewPick] = useState<"list" | "focus" | "matrix" | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const view = viewPick ?? (isPhone ? "focus" : "list");
  // Both start on the default so server and client render the same; the mount
  // effect loads this browser's saved default. Picking a sort only changes the
  // view; "Make default" is what saves it.
  const [sortMode, setSortMode] = useState<"fit" | "newest">(DEFAULT_INBOX_SORT);
  const [defaultSort, setDefaultSort] = useState<"fit" | "newest">(DEFAULT_INBOX_SORT);
  const [defaultSaveFailed, setDefaultSaveFailed] = useState(false);
  const makeSortDefault = () => {
    // Storage unavailable: nothing is saved and the button stays, so it is not a silent no-op.
    if (writeInboxSort(browserStorage(), sortMode)) { setDefaultSort(sortMode); setDefaultSaveFailed(false); }
    else setDefaultSaveFailed(true);
  };

  // persisted triage state + ephemeral selection/undo
  const [shortlist, setShortlist] = useState<ShortItem[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [cursor, setCursor] = useState(-1);
  const [undo, setUndo] = useState<UndoNotice | null>(null);
  const [writeError, setWriteError] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [hasCli, setHasCli] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [shortLoaded, setShortLoaded] = useState(false);
  const savedShortlist = useRef<string | null>(null); // the list as the server last stored it
  const shortlistSave = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const saved = readInboxSort(browserStorage());
    setSortMode(saved);
    setDefaultSort(saved);
    let legacy: ShortItem[] = [];
    try {
      const s = localStorage.getItem(SHORTLIST_KEY);
      if (s) legacy = JSON.parse(s);
    } catch {
      /* ignore */
    }
    fetch("/api/inbox/shortlist", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(({ shortlist: disk }: { shortlist: ShortItem[] }) => {
        savedShortlist.current = JSON.stringify(disk);
        // One-time move: a browser that saved before the file existed uploads its list.
        setShortlist(disk.length || !legacy.length ? disk : legacy);
        setShortLoaded(true);
      }, () => {
        // Saving stays off: a PUT now could replace a disk list this tab never saw.
        setShortlist(legacy);
        setWriteError("Could not load the shortlist from disk. Changes stay in this tab until you reload.");
      });
    try {
      const h = localStorage.getItem(HIDDEN_KEY);
      if (h) {
        const parsed = JSON.parse(h) as unknown;
        const urls = Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
        const pending = new Set(inbox.map((j) => j.url));
        setHidden(urls.filter((u) => pending.has(u)));
      }
    } catch {
      /* ignore */
    }
    setLoaded(true);
    // First SSR inbox only — later refreshes prune via the inbox effect below.
  }, []);
  // Another tab saved a default: keep the pill honest. Only defaultSort follows;
  // sortMode stays, so this tab's current view is not changed under the user.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== INBOX_SORT_STORAGE_KEY) return;
      setDefaultSort(readInboxSort(browserStorage()));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    function read() {
      try {
        const raw = localStorage.getItem(CONFIG_KEY);
        setHasCli(!!(raw && JSON.parse(raw).cliId));
      } catch {
        setHasCli(false);
      }
    }
    read();
    return subscribeConfig(window, read);
  }, []);
  // Saves run one at a time in order, each carrying the list as it was when queued,
  // so a fast Save then Remove can't land on disk reversed.
  useEffect(() => {
    if (!shortLoaded) return;
    const json = JSON.stringify(shortlist);
    shortlistSave.current = shortlistSave.current
      .then(async () => {
        if (json === savedShortlist.current) return;
        const res = await fetch("/api/inbox/shortlist", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ shortlist }) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        savedShortlist.current = json;
        try { localStorage.removeItem(SHORTLIST_KEY); } catch { /* storage blocked */ }
      })
      .catch(() => setWriteError("Could not save the shortlist to disk. It will retry on the next change."));
  }, [shortlist, shortLoaded]);
  useEffect(() => {
    if (loaded) try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(hidden)); } catch { /* quota */ }
  }, [hidden, loaded]);
  // After SSR refresh, pipeline.md [x] rows are already gone from `inbox`.
  // Drop them from the localStorage cache so "N hidden" does not linger.
  useEffect(() => {
    const pending = new Set(inbox.map((j) => j.url));
    setHidden((h) => {
      const next = h.filter((u) => pending.has(u));
      return next.length === h.length ? h : next;
    });
  }, [inbox]);
  // auto-dismiss the undo toast
  useEffect(() => {
    if (!undo || undo.busy || undo.error) return;
    const timer = setTimeout(() => setUndo((current) => current?.fn === undo.fn && !current.busy && !current.error ? null : current), 5000);
    return () => clearTimeout(timer);
  }, [undo]);

  // stable "now" for freshness (per mount)
  const now = useMemo(() => Date.now(), []);

  // Dedupe by URL — pipeline.md can list the same posting twice; it's one job, so it
  // triages once (and Save/Skip/score, all keyed by URL, act on it coherently).
  const enriched = useMemo(() => {
    const seen = new Set<string>();
    const out: { job: InboxJob; source: AtsSource | null; seniority: Seniority | null; age: number | null; eligibility: "ok" | "warn" | null }[] = [];
    for (const job of inbox) {
      if (seen.has(job.url)) continue;
      seen.add(job.url);
      out.push({
        job,
        source: sourceFromUrl(job.url),
        seniority: seniorityFromTitle(job.role),
        age: daysSince(job.postedAt, now),
        eligibility: eligibilityFromLocation(job.location, authorizedRegions),
      });
    }
    return out;
  }, [inbox, now, authorizedRegions]);

  // EVALUADA lookup: the latest evaluate worker per posting URL (running → badge).
  const scoreByUrl = useMemo(() => {
    const best = new Map<string, (typeof jobs)[number]>();
    for (const j of jobs) {
      if (!j.input || j.kind !== "evaluate") continue;
      const ex = best.get(j.input);
      if (!ex || j.startedAt > ex.startedAt) best.set(j.input, j);
    }
    const m = new Map<string, RowScore>();
    for (const [url, j] of best) {
      m.set(url, { score: j.result?.score ?? null, tone: j.result?.tone ?? "muted", jobId: j.id, running: j.status === "running", reportN: j.reportN, needsReview: evaluationNeedsReview(j) });
    }
    return m;
  }, [jobs]);

  // facet options — only surface what's actually present in the (non-hidden) data
  const availSources = useMemo(() => {
    const set = new Set<AtsSource>();
    for (const e of enriched) if (e.source && !hidden.includes(e.job.url)) set.add(e.source);
    return ATS_SOURCES.filter((s) => set.has(s));
  }, [enriched, hidden]);
  const availSeniorities = useMemo(() => {
    const set = new Set<Seniority>();
    for (const e of enriched) if (e.seniority && !hidden.includes(e.job.url)) set.add(e.seniority);
    return SENIORITY_ORDER.filter((s) => set.has(s));
  }, [enriched, hidden]);

  const facetMatched = useMemo(
    () =>
      enriched.filter((e) => {
        if (hidden.includes(e.job.url)) return false;
        if (within != null && (e.age == null || e.age > within)) return false;
        if (sources.size && (!e.source || !sources.has(e.source))) return false;
        if (seniorities.size && (!e.seniority || !seniorities.has(e.seniority))) return false;
        if (locQ.trim() && !(e.job.location || "").toLowerCase().includes(locQ.trim().toLowerCase())) return false;
        if (kw.trim() && !`${e.job.company} ${e.job.role}`.toLowerCase().includes(kw.trim().toLowerCase())) return false;
        return true;
      }),
    [enriched, hidden, within, sources, seniorities, locQ, kw],
  );
  // Band counts come from the other facets only, so picking a band never zeroes the rest.
  const bands = useMemo(() => bandCounts(facetMatched.map((e) => e.job.fit?.score)), [facetMatched]);
  const filtered = useMemo(
    () => (bandsOn.size ? facetMatched.filter((e) => bandsOn.has(fitBand(e.job.fit?.score))) : facetMatched),
    [facetMatched, bandsOn],
  );
  const bandLabel = (band: Band) =>
    band === "premier" ? t("Premier") : band === "strong" ? t("Strong") : band === "ordinary" ? t("Ordinary") : band === "low" ? t("Low") : t("Not ranked");

  // Fit order lives in core/inbox-rank.mjs. This is the only sort.
  const ordered = useMemo(() => orderInbox(filtered.map((entry) => ({
    ...entry,
    postedAt: entry.job.postedAt,
    fit: entry.job.fit ?? null,
  })), sortMode), [filtered, sortMode]);

  const anyFacet = bandsOn.size > 0 || within != null || sources.size > 0 || seniorities.size > 0 || locQ.trim() !== "" || kw.trim() !== "";
  // Keep the batch cap with filters on too: filters sit under the list, so an
  // uncapped match set pushes what the filter did off screen.
  const capped = !showAll;
  const visible = capped ? ordered.slice(0, BATCH) : ordered;
  const hiddenCount = hidden.length;
  const listTopRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setShowAll(false);
  }, [within, sources, seniorities, locQ, kw, bandsOn]);

  // ?focus=<posting url> is the alert mail's per-posting link: it opens that
  // posting in the one-at-a-time view, where Shortlist, Skip and Score sit.
  // Applied once, after the skipped list has loaded, so a later filter change
  // or a Skip moves on as usual.
  const focusParam = useSearchParams().get("focus");
  const focusApplied = useRef(false);
  const [focusGone, setFocusGone] = useState(false);
  useEffect(() => {
    if (!focusParam || focusApplied.current || !loaded) return;
    focusApplied.current = true;
    const at = ordered.findIndex((e) => e.job.url === focusParam);
    if (at < 0) {
      setFocusGone(true);
      return;
    }
    setViewPick("focus");
    if (at >= BATCH) setShowAll(true);
    setCursor(at);
  }, [focusParam, loaded, ordered]);
  // Chip/facet changes only — scrolling on every locQ/kw keystroke pulls the
  // focused text input out of view while the user is still typing.
  useEffect(() => {
    if (within == null && sources.size === 0 && seniorities.size === 0) return;
    listTopRef.current?.scrollIntoView({ block: "nearest" });
  }, [within, sources, seniorities]);
  useEffect(() => {
    setCursor((index) => (visible.length === 0 ? -1 : index < 0 ? index : Math.min(index, visible.length - 1)));
  }, [visible.length]);
  useEffect(() => {
    if (cursor < 0) return;
    document.querySelector(`[data-triage-index="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const isShortlisted = (url: string) => shortlist.some((s) => s.url === url);

  const persistSkip = async (url: string, done: boolean) => {
    await queueInboxSkip(skipChain.current, url, done);
    router.refresh();
  };
  const handleUndo = async (notice: UndoNotice) => {
    if (undoRunning.current.has(notice.fn)) return;
    undoRunning.current.add(notice.fn);
    setUndo((current) => current?.fn === notice.fn ? { ...current, busy: true, error: undefined } : current);
    try {
      await notice.fn();
      setUndo((current) => current?.fn === notice.fn ? null : current);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : t("Could not undo this skip. Please try again.");
      setUndo((current) => current?.fn === notice.fn ? { ...current, busy: false, error } : current);
    } finally {
      undoRunning.current.delete(notice.fn);
    }
  };

  const save = (job: InboxJob) => {
    if (isShortlisted(job.url) || !canScoreInboxJob(scoreByUrl.get(job.url))) return;
    setShortlist((s) => [...s, { url: job.url, company: job.company, role: job.role }]);
  };
  const skip = (job: InboxJob) => {
    setWriteError("");
    setSelected((current) => selectionWithout(current, job.url));
    setHidden((h) => (h.includes(job.url) ? h : [...h, job.url]));
    const actions = createInboxSkipActions((done) => persistSkip(job.url, done), () => {
      setHidden((h) => h.filter((u) => u !== job.url));
      setUndo((current) => current?.fn === notice.fn && !current.busy ? null : current);
      setWriteError(t("Could not skip {company}. Please try Skip again.", { company: job.company }));
    });
    const notice: UndoNotice = {
      label: t("Skipped {company}", { company: job.company }),
      fn: async () => {
        await actions.undo();
        setHidden((h) => h.filter((u) => u !== job.url));
      },
    };
    setUndo(notice);
    void actions.skip();
  };
  const restoreHidden = async () => {
    if (restoreRunning.current) return;
    restoreRunning.current = true;
    setRestoring(true);
    const urls = hidden;
    setWriteError("");
    try {
      await Promise.all(urls.map((url) => persistSkip(url, false).then(() => {
        setHidden((h) => h.filter((u) => u !== url));
      }).catch(() => setWriteError(t("Some jobs could not be restored. Try restore again.")))));
    } finally {
      restoreRunning.current = false;
      setRestoring(false);
    }
  };
  const toggleSelect = (url: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(url)) n.delete(url);
      else n.add(url);
      return n;
    });
  const saveSelected = () => {
    const add = enriched
      .filter((e) => selected.has(e.job.url) && !isShortlisted(e.job.url) && canScoreInboxJob(scoreByUrl.get(e.job.url)))
      .map((e) => ({ url: e.job.url, company: e.job.company, role: e.job.role }));
    if (add.length) setShortlist((s) => [...s, ...add]);
    setSelected(new Set());
  };
  const skipUrls = (jobs: InboxJob[], label: string) => {
    const urls = [...new Set(jobs.map((job) => job.url))];
    if (urls.length === 0) return;
    setWriteError("");
    setHidden((h) => [...h, ...urls.filter((url) => !h.includes(url))]);
    setSelected(new Set());
    const notice: UndoNotice = {
      label,
      fn: async () => {
        await restoreSkippedUrls(urls, (url) => persistSkip(url, false), (url) => {
          setHidden((h) => h.filter((item) => item !== url));
        });
      },
    };
    setUndo(notice);
    // Each failure shows as soon as that request rejects. A hung request must
    // not hide it. The page still refreshes once, after the whole batch settles.
    const alreadyHidden = new Set(hidden);
    void reportSkipRejections(
      urls.map((url) => queueInboxSkip(skipChain.current, url, true)),
      (index) => {
        const url = urls[index];
        if (!alreadyHidden.has(url)) setHidden((h) => h.filter((item) => item !== url));
        setWriteError(t("Could not skip every selected role."));
        setUndo((current) => current?.fn === notice.fn ? { ...current, error: t("Could not skip every selected role.") } : current);
      },
    ).finally(() => router.refresh());
  };
  const skipSelected = () => {
    const jobs = skippableJobs(enriched.filter((e) => selected.has(e.job.url)).map((e) => e.job), scoreByUrl);
    skipUrls(jobs, t("Skipped {n}", { n: jobs.length }));
  };

  // Focus view: the cursor row is the one on screen; Save and Next move on, Skip lets the next row slide in.
  const focusIndex = visible.length ? Math.min(Math.max(cursor, 0), visible.length - 1) : -1;
  const focusRow = focusIndex >= 0 ? visible[focusIndex] : null;
  const focusMove = (delta: 1 | -1) => {
    if (delta > 0 && capped && focusIndex >= visible.length - 1) setShowAll(true);
    setCursor(Math.max(0, focusIndex + delta));
  };

  const keyActions = useRef({
    save, skip, skipSelected, selectedSize: selected.size, visible, cursor, capped, orderedLength: ordered.length, scoreByUrl, view,
  });
  useLayoutEffect(() => {
    keyActions.current = { save, skip, skipSelected, selectedSize: selected.size, visible, cursor, capped, orderedLength: ordered.length, scoreByUrl, view };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      const typing = typingFromTarget(target instanceof Element ? {
        tagName: target.tagName,
        type: target instanceof HTMLInputElement ? target.type : undefined,
        isContentEditable: target instanceof HTMLElement && target.isContentEditable,
        closestDialog: Boolean(target.closest("dialog, [role='dialog']")),
      } : null);
      const current = keyActions.current;
      const command = inboxCommand({
        key: event.key,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        typing,
        composing: event.isComposing || event.key === "Process",
        selected: current.selectedSize,
        repeat: event.repeat,
      });
      if (!command) return;
      // Matrix shows only the picked dot, so the list cursor points at a row that
      // is not on screen: s or x would save or skip a posting unseen.
      if (current.view === "matrix" && command !== "skip-selected") return;
      if (command === "next" || command === "prev") {
        event.preventDefault();
        const delta = command === "next" ? 1 : -1;
        if (command === "next" && current.capped && current.cursor >= current.visible.length - 1 && current.orderedLength > current.visible.length) {
          setShowAll(true);
          return;
        }
        setCursor((index) => moveCursor(index, current.visible.length, delta));
        return;
      }
      if (command === "skip-selected") {
        event.preventDefault();
        current.skipSelected();
        return;
      }
      // With no cursor yet, s or x only shows it on the first row. Acting on a
      // row the user cannot see yet would save or skip it unseen.
      if (current.cursor < 0) {
        if (current.visible.length === 0) return;
        event.preventDefault();
        setCursor(0);
        return;
      }
      const index = current.cursor;
      const row = current.visible[index];
      if (!row || inboxScoreTarget(current.scoreByUrl.get(row.job.url)).evaluated) return;
      event.preventDefault();
      if (command === "save") {
        if (!canScoreInboxJob(current.scoreByUrl.get(row.job.url))) return;
        current.save(row.job);
        setCursor(moveCursor(index, current.visible.length, 1));
        return;
      }
      if (command === "skip") {
        current.skip(row.job);
        setCursor(cursorAfterRemoval(index, index));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const scoreable = jobsReady ? shortlist.filter((item) => canScoreInboxJob(scoreByUrl.get(item.url))) : [];
  const reviewCount = shortlist.filter((item) => scoreByUrl.get(item.url)?.needsReview).length;
  const estimate = useMemo(() => {
    if (scoreable.length === 0) return {};
    return estimateRunCost(jobs, "evaluate", scoreable.length, sections);
  }, [jobs, scoreable.length, sections]);

  const scoreShortlist = () => {
    if (scoreable.length === 0) return;
    const batchId = `shortlist-${Date.now()}`;
    for (const it of scoreable) {
      startJob({ title: t("Score · {company}", { company: it.company }), subtitle: it.role, kind: "evaluate", input: it.url, page: "/pipeline", batchId, evaluationSections: sections });
    }
    const sent = new Set(scoreable.map((item) => item.url));
    setShortlist((items) => items.filter((item) => !sent.has(item.url)));
  };

  // Prepare cost estimate — sibling of `estimate`, sampled from tailor workers;
  // while no tailor history exists, pdf runs seed it (same content-tailoring
  // worker class). {} when there are no samples at all — the tray says so.
  const prepEstimate = useMemo(() => {
    let samples = jobs.filter((j) => j.kind === "tailor" && j.status === "done" && j.cost?.tokens).map((j) => j.cost!);
    if (!samples.length) samples = jobs.filter((j) => j.kind === "pdf" && j.status === "done" && j.cost?.tokens).map((j) => j.cost!);
    if (!samples.length || shortlist.length === 0) return {};
    const avgT = samples.reduce((a, c) => a + c.tokens, 0) / samples.length;
    const usds = samples.filter((s) => s.usd != null).map((s) => s.usd!);
    const avgUsd = usds.length ? usds.reduce((a, c) => a + c, 0) / usds.length : undefined;
    return { tokens: Math.round(avgT * shortlist.length), usd: avgUsd != null ? +(avgUsd * shortlist.length).toFixed(2) : undefined };
  }, [jobs, shortlist.length]);

  // Free batch characterization for "Prepare N" — from scores already on the
  // client. null slot = blocked: no completed evaluation to tailor against
  // (never shortlisted for scoring, still running, or a run with no score).
  const prepBatch = useMemo(
    () =>
      characterizeBatch(
        shortlist.map((it) => {
          const s = scoreByUrl.get(it.url);
          return s && !s.running && s.score != null ? s.score : null;
        }),
      ),
    [shortlist, scoreByUrl],
  );

  const [prep, setPrep] = useState<PrepProgress>({ running: false, label: null, byUrl: {} });

  // "Prepare shortlist" — the tray's second spend. POSTs the batch to /api/prepare
  // and reads the same NDJSON event stream job-store reads from /api/run; per-item
  // {type:"item"} outcomes flip the tray rows the way score results flip triage
  // rows. The shortlist is NOT cleared: rows stay visible carrying their badge.
  // Preparation only — nothing on this path (client or server) submits anything.
  const prepareShortlist = async () => {
    if (prep.running) return;
    const urls = shortlist.map((it) => it.url);
    const cliId = readSavedCliId() || (await resolveCliId());
    if (!cliId) {
      setPrep({ running: false, label: "No CLI configured — open Config and click Save config", byUrl: {} });
      return;
    }
    setPrep({ running: true, label: "Starting…", byUrl: {} });
    const byUrl: PrepProgress["byUrl"] = {};
    let summary = "";
    const finish = (label: string) => {
      setPrep({ running: false, label, byUrl: { ...byUrl } });
      // Every prepared item already wrote a real report/tracker note — tell
      // server-snapshot surfaces (Today, pipeline) to refetch (job-store pattern).
      window.dispatchEvent(new CustomEvent("co-job-done", { detail: { kind: "prepare" } }));
    };
    try {
      const res = await fetch("/api/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ urls, cliId }),
      });
      if (!res.ok || !res.body) {
        const e = await res.json().catch(() => ({}));
        setPrep({ running: false, label: e.error || "Failed to start", byUrl: {} });
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === "status") {
              setPrep((p) => ({ ...p, label: ev.label }));
            } else if (ev.type === "item" && typeof ev.url === "string") {
              byUrl[ev.url] = ev.status === "prepared" ? "prepared" : "failed";
              setPrep((p) => ({ ...p, byUrl: { ...byUrl } }));
            } else if (ev.type === "done") {
              // finish happens on stream-close (job-store pattern); latch the summary
              summary = `Prepared ${ev.prepared ?? 0} of ${urls.length}${ev.failed ? ` · ${ev.failed} failed` : ""} — review before anything is sent`;
            } else if (ev.type === "error") {
              finish(ev.msg || "Error");
              return;
            }
          } catch {
            /* skip malformed line */
          }
        }
      }
      finish(summary || "Interrupted — check what landed before re-running");
    } catch {
      finish("Connection error");
    }
  };

  return (
    <div className={cn("mt-4 max-w-3xl lg:grid lg:max-w-6xl lg:grid-cols-[16rem_minmax(0,1fr)] lg:items-start lg:gap-x-8", shortlist.length > 0 && "pb-28 sm:pb-24")}>
      <div className="min-w-0 lg:col-start-2 lg:row-start-1">
      {writeError && <p role="alert" className="mb-3 text-sm text-bad-text">{writeError}</p>}
      {/* Keep recovery mounted when the last Skip refreshes to an empty inbox. */}
      <div hidden={inbox.length === 0}>
      {/* batch header: fresh/filtered slice by default; "See all" lifts the cap */}
      <div ref={listTopRef} className="mt-4 flex items-baseline justify-between gap-3">
        <p className="eyebrow text-xs font-semibold text-muted">
          {anyFacet
            ? t.n(filtered.length, "{n} match", "{n} matches")
            : capped
              ? (sortMode === "newest" ? t("Fresh — worth a look") : t("Best fits"))
              : t("All roles")}
        </p>
        <div className="flex flex-wrap items-center justify-end gap-x-3">
          <div role="group" aria-label={t("Inbox view")} className="flex items-center gap-2 text-xs">
            {(["list", "focus", "matrix"] as const).map((mode) => (
              <button key={mode} type="button" aria-pressed={view === mode} onClick={() => setViewPick(mode)} className={cn("inline-flex items-center hover:text-foreground focus-ring max-sm:min-h-[44px] max-sm:min-w-[44px] max-sm:justify-center", view === mode ? "font-medium text-foreground" : "text-faint")}>
                {mode === "list" ? t("List") : mode === "focus" ? t("Focus") : t("Matrix")}
              </button>
            ))}
            <span aria-hidden="true" className="text-border">|</span>
          </div>
          <div role="group" aria-label={t("Sort inbox")} className="flex items-center gap-2 text-xs">
            <button type="button" aria-pressed={sortMode === "fit"} onClick={() => { setSortMode("fit"); setDefaultSaveFailed(false); }} className={cn("inline-flex items-center hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px] max-sm:justify-center", sortMode === "fit" ? "font-medium text-foreground" : "text-faint")}>{t("Best fit")}</button>
            <button type="button" aria-pressed={sortMode === "newest"} onClick={() => { setSortMode("newest"); setDefaultSaveFailed(false); }} className={cn("inline-flex items-center hover:text-foreground max-sm:min-h-[44px] max-sm:min-w-[44px] max-sm:justify-center", sortMode === "newest" ? "font-medium text-foreground" : "text-faint")}>{t("Newest")}</button>
            <span aria-hidden="true" className="text-border">|</span>
            <button
              type="button"
              disabled={sortMode === defaultSort}
              onClick={makeSortDefault}
              className="inline-flex items-center rounded-full border border-border px-2.5 py-0.5 text-faint transition-colors duration-150 ease-out hover:text-foreground focus-ring disabled:border-transparent disabled:text-brand-text max-sm:min-h-[44px] max-sm:justify-center"
            >
              {sortMode === defaultSort ? t("✓ Default") : t("Make default")}
            </button>
            {/* Always mounted: a live region announces only text that changes inside it. */}
            <span role="status" className="text-bad-text">{defaultSaveFailed ? t("Can’t save in this browser") : ""}</span>
          </div>
          {hiddenCount > 0 && (
            <Button variant="ghost" size="sm" onClick={() => void restoreHidden()} disabled={restoring} aria-busy={restoring} className="text-faint">
              {restoring ? t("{n} hidden · restoring…", { n: hiddenCount }) : t("{n} hidden · restore", { n: hiddenCount })}
            </Button>
          )}
        </div>
      </div>

      {bands.length > 1 && (
        <div role="group" aria-label={t("Match band")} className="mt-2 flex flex-wrap gap-1.5">
          {bands.map(({ band, count }) => (
            <button
              key={band}
              type="button"
              aria-pressed={bandsOn.has(band)}
              onClick={() => setBandsOn((set) => { const n = new Set(set); n.has(band) ? n.delete(band) : n.add(band); return n; })}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-colors duration-150 ease-out focus-ring max-sm:min-h-11",
                bandsOn.has(band) ? "border-brand/40 bg-brand-soft text-foreground" : "border-border text-muted hover:text-foreground",
              )}
            >
              <span aria-hidden className={cn("size-1.5 rounded-full", BAND_DOT[band])} />
              {bandLabel(band)}
              <span className="tabular-nums text-muted">{count}</span>
            </button>
          ))}
        </div>
      )}

      {/* multi-select action bar */}
      {selected.size > 0 && (
        <div className="mt-2 flex items-center gap-2 rounded-xl border border-brand/30 bg-brand-soft px-3 py-2 text-sm">
          <span className="font-medium text-brand-text tabular-nums">{t("{n} selected", { n: selected.size })}</span>
          <Button size="sm" onClick={saveSelected}>
            {t("Save to shortlist")}
          </Button>
          <Button variant="secondary" size="sm" onClick={skipSelected}>
            {t("Skip selected")}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())} className="text-muted">
            {t("Clear")}
          </Button>
        </div>
      )}

      {focusGone && (
        <p className="mt-3 text-sm text-muted">
          {t("The posting from your alert is no longer in the inbox: it was scored, skipped or aged out.")}
        </p>
      )}

      {view === "matrix" ? (() => {
        const pick = ordered.find((e) => e.job.url === picked);
        return (
          <>
            <InboxMatrix
              rows={ordered}
              scoreByUrl={scoreByUrl}
              targets={triage?.fitTargets ?? null}
              targetSeniority={targetSeniority}
              picked={pick ? picked : null}
              onPick={setPicked}
              onSkipPile={(jobs) => { const skippable = skippableJobs(jobs, scoreByUrl); skipUrls(skippable, t("Skipped {n}", { n: skippable.length })); }}
            />
            {pick && (
              <ul className="relative mt-3 overflow-hidden rounded-xl border border-border bg-surface/40">
                <TriageRow
                  key={pick.job.url}
                  index={0}
                  cursor={false}
                  job={pick.job}
                  source={pick.source}
                  age={pick.age}
                  reason={pick.fit?.reason ?? ""}
                  seniority={pick.seniority}
                  eligibility={pick.eligibility}
                  targetSeniority={targetSeniority}
                  scored={scoreByUrl.get(pick.job.url)}
                  postingAge={ages[pick.job.url]}
                  selected={selected.has(pick.job.url)}
                  shortlisted={isShortlisted(pick.job.url)}
                  onToggleSelect={() => toggleSelect(pick.job.url)}
                  onSave={() => save(pick.job)}
                  onSkip={() => { skip(pick.job); setPicked(null); }}
                />
              </ul>
            )}
          </>
        );
      })() : view === "focus" && focusRow ? (
        <div className="mt-3">
          <p className="mb-2 flex items-center justify-between text-xs text-muted">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className={cn("size-1.5 rounded-full", BAND_DOT[fitBand(focusRow.fit?.score)])} />
              {bandLabel(fitBand(focusRow.fit?.score))}
            </span>
            <span className="tabular-nums">{t("{n} of {total}", { n: focusIndex + 1, total: ordered.length })}</span>
          </p>
          <ul className="relative overflow-hidden rounded-xl border border-border bg-surface/40">
            <AnimatePresence initial={false} mode="popLayout">
              <TriageRow
                key={focusRow.job.url}
                index={focusIndex}
                cursor={false}
                job={focusRow.job}
                source={focusRow.source}
                age={focusRow.age}
                reason={focusRow.fit?.reason ?? ""}
                seniority={focusRow.seniority}
                eligibility={focusRow.eligibility}
                targetSeniority={targetSeniority}
                scored={scoreByUrl.get(focusRow.job.url)}
                postingAge={ages[focusRow.job.url]}
                selected={selected.has(focusRow.job.url)}
                shortlisted={isShortlisted(focusRow.job.url)}
                onToggleSelect={() => toggleSelect(focusRow.job.url)}
                onSave={() => save(focusRow.job)}
                onSkip={() => skip(focusRow.job)}
                focus
              />
            </AnimatePresence>
          </ul>
          <div className="mt-3 grid grid-cols-[auto_1fr_1fr_auto] gap-2">
            <Button variant="ghost" size="icon" onClick={() => focusMove(-1)} disabled={focusIndex === 0} aria-label={t("Previous")}>
              <ChevronLeft aria-hidden className="size-4" />
            </Button>
            <Button variant="secondary" size="lg" onClick={() => { skip(focusRow.job); setCursor(focusIndex); }}>
              <X aria-hidden className="size-4" /> {t("Skip")}
            </Button>
            <Button
              size="lg"
              onClick={() => { save(focusRow.job); focusMove(1); }}
              disabled={isShortlisted(focusRow.job.url) || !canScoreInboxJob(scoreByUrl.get(focusRow.job.url))}
            >
              {isShortlisted(focusRow.job.url) ? <BookmarkCheck aria-hidden className="size-4" /> : <Bookmark aria-hidden className="size-4" />}
              {isShortlisted(focusRow.job.url) ? t("Shortlisted") : t("Shortlist")}
            </Button>
            <Button variant="ghost" size="icon" onClick={() => focusMove(1)} disabled={focusIndex >= ordered.length - 1} aria-label={t("Next")}>
              <ChevronRight aria-hidden className="size-4" />
            </Button>
          </div>
        </div>
      ) : visible.length > 0 ? (
        // relative: popLayout pins an exiting row absolutely inside this list.
        <ul className="relative mt-3 divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface/40">
          <AnimatePresence initial={false} mode="popLayout">
            {visible.flatMap((e, index) => {
              // Best-fit order runs band by band, so each band opens with a header.
              const band = fitBand(e.fit?.score);
              const header = sortMode === "fit" && (index === 0 || fitBand(visible[index - 1].fit?.score) !== band) ? (
                <motion.li key={`band-${band}`} {...listItem} className="flex items-center justify-between bg-surface-muted/50 px-4 py-1.5">
                  <span className="inline-flex items-center gap-1.5 eyebrow text-2xs font-semibold text-muted">
                    <span aria-hidden className={cn("size-1.5 rounded-full", BAND_DOT[band])} />
                    {bandLabel(band)}
                  </span>
                  <span className="text-2xs tabular-nums text-muted">{bands.find((b) => b.band === band)?.count ?? 0}</span>
                </motion.li>
              ) : null;
              const row = (
              <TriageRow
                key={e.job.url}
                index={index}
                cursor={cursor === index}
                job={e.job}
                source={e.source}
                age={e.age}
                reason={e.fit?.reason ?? ""}
                seniority={e.seniority}
                eligibility={e.eligibility}
                targetSeniority={targetSeniority}
                scored={scoreByUrl.get(e.job.url)}
                postingAge={ages[e.job.url]}
                selected={selected.has(e.job.url)}
                shortlisted={isShortlisted(e.job.url)}
                onToggleSelect={() => toggleSelect(e.job.url)}
                onSave={() => save(e.job)}
                onSkip={() => skip(e.job)}
              />
              );
              return header ? [header, row] : [row];
            })}
          </AnimatePresence>
        </ul>
      ) : (
        <Card inset className="mt-3 border-dashed bg-surface/30 px-6 py-10 text-center">
          <p className="font-display text-lg">{t("No matches")}</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{t("Loosen the filters to see more of your inbox.")}</p>
        </Card>
      )}

      {/* "See all N" — when the batch is capping a larger (optionally filtered) list */}
      {view === "list" && capped && ordered.length > BATCH && (
        <Button
          variant="secondary"
          onClick={() => setShowAll(true)}
          className="mt-3 w-full bg-surface/40 text-muted hover:border-brand/40 hover:bg-surface/40 hover:text-brand-text"
        >
          {anyFacet ? t("See all {n} matches →", { n: ordered.length }) : t("See all {n} in inbox →", { n: ordered.length })}
        </Button>
      )}

      {/* empty-shortlist guidance (only once there's nothing saved) */}
      {shortlist.length === 0 && (
        <p className="mt-4 text-center text-xs text-faint">{t("Shortlist roles worth a look, then score them together — one token spend.")}</p>
      )}
      </div>
      <LinkedInPaste />
      </div>
      <div hidden={inbox.length === 0} className="lg:sticky lg:top-6 lg:col-start-1 lg:row-start-1 lg:mt-4">
      <FacetChips
        within={within}
        setWithin={setWithin}
        sources={sources}
        toggleSource={(s) => setSources((set) => { const n = new Set(set); n.has(s) ? n.delete(s) : n.add(s); return n; })}
        seniorities={seniorities}
        toggleSeniority={(s) => setSeniorities((set) => { const n = new Set(set); n.has(s) ? n.delete(s) : n.add(s); return n; })}
        locQ={locQ}
        setLocQ={setLocQ}
        kw={kw}
        setKw={setKw}
        availSources={availSources}
        availSeniorities={availSeniorities}
        resultCount={filtered.length}
        totalCount={enriched.length - hiddenCount}
        anyActive={anyFacet}
        onClear={() => { setBandsOn(new Set()); setWithin(null); setSources(new Set()); setSeniorities(new Set()); setLocQ(""); setKw(""); }}
      />
      <p className="mt-3 text-xs text-faint max-sm:hidden">{t("j and k move. s shortlists. x skips. Shift+X skips the checked rows.")}</p>
      </div>

      {/* undo toast (sits above the tray) */}
        <AnimatePresence initial={false}>
          {undo && (
            <motion.div
              key="undo"
              {...listItem}
              className={cn("fixed inset-x-0 z-40 flex justify-center px-4", shortlist.length > 0 ? "bottom-24 sm:bottom-24" : "bottom-20 sm:bottom-6")}
            >
              <div className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-surface py-1.5 pl-4 pr-1.5 text-sm shadow-overlay">
                <div className="min-w-0 flex-1 break-words">
                  <span className="text-muted" role="status">{undo.label}</span>
                  {undo.error && <p role="alert" className="text-bad-text">{undo.error}</p>}
                </div>
                <Button variant="ghost" size="sm" onClick={() => void handleUndo(undo)} disabled={undo.busy} aria-busy={Boolean(undo.busy)} className="shrink-0 text-brand-text hover:text-brand-text">
                  <Undo2 aria-hidden className="size-3.5" /> {undo.busy ? t("Undoing…") : undo.error ? t("Retry undo") : t("Undo")}
                </Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

      <ShortlistTray
        items={shortlist}
        scoreCount={scoreable.length}
        reviewCount={reviewCount}
        sections={sections}
        onSectionsChange={setSections}
        estimate={estimate}
        prepEstimate={prepEstimate}
        batch={prepBatch}
        prep={prep}
        hasCli={hasCli}
        onRemove={(url) => setShortlist((s) => s.filter((x) => x.url !== url))}
        onClear={() => setShortlist([])}
        onScore={scoreShortlist}
        onPrepare={prepareShortlist}
      />
    </div>
  );
}
