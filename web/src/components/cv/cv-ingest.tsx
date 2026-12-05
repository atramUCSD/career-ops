"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { noMarkdownImages } from "@/lib/markdown-options.mjs";
import { Upload, FileText, Loader2, Check, AlertTriangle, Lock, ArrowRight, RotateCcw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/field";
import { listItem } from "@/components/ui/motion";
import { instrumentSerif } from "@/lib/fonts";
import { cvStreamErrorMessage, parseCvStream, type CvSeed } from "@/lib/cv/quality";
import { cvReadiness } from "@/lib/cv/readiness.mjs";
import { ingestErrorMessage } from "@/lib/cv/ingest-error.mjs";
import { cvIngestSaveBody } from "@/lib/cv-write.mjs";
import { canReviewIngest, planIngestSave } from "@/lib/cv-ingest-base.mjs";
import { DEFAULT_FILTERS, filtersToParams } from "@/lib/explore";
import { CV_UPLOAD_ACCEPT, cvUploadError } from "@/lib/cv/upload.mjs";
import { useT } from "@/components/i18n-provider";

type Phase = "input" | "parsing" | "review" | "saving" | "error";

function cliId(): string | null {
  try {
    return JSON.parse(localStorage.getItem("career-ops:config") || "{}").cliId || null;
  } catch {
    return null;
  }
}

const STYLE = `
.co-cvdrop{position:relative;border:1.5px dashed color-mix(in srgb, var(--fg) 22%, transparent);border-radius:1rem;transition:border-color .2s,background .2s}
.co-cvdrop[data-over="true"]{border-color:var(--brand);background:color-mix(in srgb,var(--brand) 5%,transparent)}
`;

// onSaved takes over after the save: the caller decides where to go next, and
// the Explorer redirect only runs without one (never in the editor variant).
// embedded drops the frosted fill for a parent that is already glass (no glass on glass).
export function CvIngest({
  onSaved,
  onSavingChange,
  variant = "onboarding",
  embedded = false,
}: {
  onSaved?: (content: string, seed: CvSeed | null) => void;
  onSavingChange?: (saving: boolean) => void;
  variant?: "onboarding" | "editor";
  embedded?: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("input");
  const [paste, setPaste] = useState("");
  const [over, setOver] = useState(false);
  const [trace, setTrace] = useState("");
  const [md, setMd] = useState("");
  const [seed, setSeed] = useState<CvSeed | null>(null);
  const [err, setErr] = useState("");
  const [showConfigLink, setShowConfigLink] = useState(false);
  const [saveErr, setSaveErr] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const baseRef = useRef<{ content: string; exists: boolean } | null>(null);
  const baseLoad = useRef<Promise<{ content: string; exists: boolean }> | null>(null);
  const [baseReady, setBaseReady] = useState(false);
  const [baseFailed, setBaseFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [waitingForBase, setWaitingForBase] = useState(false);
  const loadBase = useCallback((force = false) => {
    if (!force && baseRef.current) return Promise.resolve(baseRef.current);
    if (!force && baseLoad.current) return baseLoad.current;
    const run = fetch("/api/cv")
      .then(async (r) => {
        if (!r.ok) throw new Error("load failed");
        const data = (await r.json()) as { content?: unknown; exists?: unknown };
        const base = {
          content: typeof data.content === "string" ? data.content : "",
          exists: data.exists === true,
        };
        if (baseLoad.current !== run) return base;
        baseRef.current = base;
        setBaseReady(true);
        setBaseFailed(false);
        setConflict(false);
        return base;
      })
      .catch((err) => {
        if (baseLoad.current === run) {
          baseLoad.current = null;
          baseRef.current = null;
          setBaseReady(false);
          setBaseFailed(true);
        }
        throw err;
      });
    baseLoad.current = run;
    return run;
  }, []);
  const enterReview = useCallback(() => {
    if (canReviewIngest(baseRef.current)) {
      setWaitingForBase(false);
      setPhase("review");
      return;
    }
    setWaitingForBase(true);
    setTrace(t("Reading the CV already on this machine…"));
    setShowConfigLink(false);
    setPhase("parsing");
  }, [t]);
  useEffect(() => {
    void loadBase(false).catch(() => {});
  }, [loadBase]);
  useEffect(() => {
    if (waitingForBase && baseReady && canReviewIngest(baseRef.current)) {
      setWaitingForBase(false);
      setPhase("review");
    }
  }, [waitingForBase, baseReady]);
  const requestRef = useRef<AbortController | null>(null);
  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => { onSavingChange?.(phase === "saving"); }, [phase, onSavingChange]);

  const readiness = md ? cvReadiness(md) : null;

  // Stream the ingest, parsing markers live.
  const runStream = useCallback(async (init: RequestInit) => {
    setShowConfigLink(false);
    setPhase("parsing");
    setTrace(t("Reading your CV…"));
    setErr("");
    setMd("");
    setSeed(null);
    setSaveErr("");
    const abort = new AbortController();
    requestRef.current?.abort();
    requestRef.current = abort;
    try {
      const r = await fetch("/api/cv/ingest", { ...init, signal: abort.signal });
      const failure = await ingestErrorMessage(r);
      if (failure) {
        setErr(failure.message);
        setShowConfigLink(failure.configLink === true);
        setPhase("error");
        return;
      }
      if (!r.body) {
        setErr(t("No response."));
        setPhase("error");
        return;
      }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parsed = parseCvStream(buf);
        if (parsed.error) {
          setErr(cvStreamErrorMessage(parsed.error));
          setPhase("error");
          await reader.cancel();
          return;
        }
        if (parsed.trace) setTrace(parsed.trace.split("\n").filter(Boolean).slice(-1)[0] || t("Reading your CV…"));
        if (parsed.markdown) setMd(parsed.markdown);
        if (parsed.seed) setSeed(parsed.seed);
      }
      buf += dec.decode();
      const final = parseCvStream(buf);
      if (final.error || !buf.includes("<<cv:end>>") || !final.markdown.trim()) {
        setErr(t("Couldn't finish reading the CV. Try again or paste the text instead."));
        setPhase("error");
        return;
      }
      setMd(final.markdown);
      setSeed(final.seed);
      enterReview();
    } catch (e) {
      if (abort.signal.aborted) return;
      setErr(e instanceof Error ? e.message : t("stream error"));
      setPhase("error");
    }
  }, [enterReview, t]);

  const ingestText = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      setShowConfigLink(false);
      setErr(t("That looks empty — paste your CV instead."));
      setPhase("error");
      return;
    }
    // Pasted text is already readable. Same path as a .md/.txt drop — no CLI.
    // (PDF/DOCX still need a CLI below.)
    const id = cliId();
    if (!id) {
      setSeed(null);
      setMd(trimmed);
      enterReview();
      return;
    }
    void runStream({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: trimmed, cliId: id }) });
  };

  const ingestFile = (file: File) => {
    const error = cvUploadError(file);
    if (error) {
      setShowConfigLink(false);
      setErr(error);
      setPhase("error");
      return;
    }
    // .md/.txt/.markdown fast path — plain text, NO CLI needed, instant.
    if (/\.(md|markdown|txt)$/i.test(file.name)) {
      file
        .text()
        .then((text) => {
          if (!text.trim()) {
            setShowConfigLink(false);
            setErr(t("That file looks empty — paste your CV instead."));
            setPhase("error");
            return;
          }
          setSeed(null);
          setMd(text.trim());
          enterReview();
        })
        .catch(() => {
          setShowConfigLink(false);
          setErr(t("Couldn't read that file — paste your CV instead."));
          setPhase("error");
        });
      return;
    }
    // PDF/TeX/Word → the user's CLI converts it. The server can also resolve
    // the sole installed CLI when no preference has been saved yet.
    const id = cliId();
    const form = new FormData();
    form.append("file", file);
    form.append("cliId", id || "");
    void runStream({ method: "POST", body: form });
  };

  const save = async () => {
    if (!md.trim()) {
      setSaveErr(t("Your CV looks empty — paste it again."));
      return;
    }
    setSaveErr("");
    const plan = planIngestSave(baseRef.current, { conflict });
    if (!plan.post) {
      setSaveErr(
        plan.reason === "conflict"
          ? t("cv.md changed somewhere else. Load the current file, then save again if you still want to replace it.")
          : t("The current CV was not read. Load it before saving."),
      );
      setPhase("review");
      return;
    }
    setPhase("saving");
    try {
      const r = await fetch("/api/cv", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cvIngestSaveBody(md, plan.base)),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        if (r.status === 409) setConflict(true);
        setSaveErr(d.error || t("Couldn't save your CV — try again."));
        setPhase("review"); // keep the parsed CV so they don't lose it
        return;
      }
    } catch {
      setSaveErr(t("Couldn't save your CV — check your connection and try again."));
      setPhase("review");
      return;
    }
    window.dispatchEvent(new CustomEvent("co-cv-saved"));
    onSaved?.(md, seed);
    if (onSaved || variant === "editor") return;
    // WOW #1 — land in the Explorer with the CV-derived filters in the URL + run=1,
    // so the Explorer auto-fires the FREE scan itself (robust, no push/replaceState race).
    // GENEROUS first scan so it never comes back empty (that would kill the wow): roles
    // only + a wide 30-day window; location stays a refinement for the deepen step, NOT a
    // hard exclude (allow=[] passes everything). Recall over precision for the first reveal.
    const roles = seed?.roles?.length ? seed.roles : seed?.title ? [seed.title] : [];
    const f = { ...DEFAULT_FILTERS, ats: [...DEFAULT_FILTERS.ats], positive: roles, sinceDays: 30 };
    const qs = filtersToParams(f);
    router.push(`/explore?${qs}${qs ? "&" : ""}run=1`);
  };

  // ── INPUT ──
  if (phase === "input" || phase === "error") {
    return (
      <div className="relative space-y-3">
        <style>{STYLE}</style>
        <div
          className="co-cvdrop p-5 field-focus-within"
          data-over={over}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) ingestFile(f);
          }}
        >
          {/* Borderless on purpose: the dashed drop zone is the field edge and carries the focus state. */}
          <textarea
            aria-label="Paste your CV"
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && paste.trim()) ingestText(paste.trim());
            }}
            placeholder={t("Paste your CV here — or drop a PDF, TeX or Markdown file below. We'll convert it to cv.md.")}
            className="h-32 w-full resize-none bg-transparent text-sm leading-relaxed outline-none placeholder:text-faint"
          />
          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border pt-3">
            <Button type="button" variant="secondary" size="sm" onClick={() => fileRef.current?.click()}>
              <Upload aria-hidden className="size-3.5" /> {t("Choose file")}
            </Button>
            <input ref={fileRef} aria-label={t("Upload CV file")} type="file" accept={CV_UPLOAD_ACCEPT} hidden onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) ingestFile(file);
            }} />
            <span className="inline-flex items-center gap-1 text-2xs text-faint">
              <Lock aria-hidden className="size-3" /> {t("Converted with your configured AI CLI.")}
            </span>
            <Button type="button" disabled={!paste.trim()} onClick={() => ingestText(paste.trim())} className="ml-auto">
              {t("Read my CV")} <ArrowRight aria-hidden className="size-4" />
            </Button>
          </div>
        </div>
        <AnimatePresence initial={false} mode="popLayout">
          {phase === "error" && (
            <motion.div key={showConfigLink ? "needs-cli" : "err"} role="alert" {...listItem}>
              {showConfigLink ? (
                <Card inset tone="warn" className="flex flex-wrap items-center gap-2 text-sm text-warn">
                  <AlertTriangle aria-hidden className="size-3.5 shrink-0" />
                  <span>{err} {t("Drop a .md or .txt file to continue without a CLI.")}</span>
                  <Link
                    href="/config"
                    className="ml-auto inline-flex items-center gap-1 rounded-md bg-warn/15 px-2 py-0.5 font-medium text-warn transition-colors duration-150 ease-out hover:bg-warn/25 focus-ring max-sm:min-h-11"
                  >
                    {t("Connect your AI CLI")} <ArrowRight aria-hidden className="size-3.5" />
                  </Link>
                </Card>
              ) : (
                <p className="flex items-center gap-1.5 text-sm text-warn">
                  <AlertTriangle aria-hidden className="size-3.5 shrink-0" /> {err}
                </p>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  const acceptCurrentFile = async () => {
    setSaveErr("");
    setErr("");
    try {
      await loadBase(true);
    } catch {
      const message = t("The current CV could not be read. Load it again before saving.");
      if (waitingForBase) setErr(message);
      else setSaveErr(message);
    }
  };

  const startOver = () => {
    baseRef.current = null;
    baseLoad.current = null;
    setBaseReady(false);
    setBaseFailed(false);
    setConflict(false);
    setWaitingForBase(false);
    setMd("");
    setSeed(null);
    setSaveErr("");
    setPhase("input");
    void loadBase(true).catch(() => {});
  };

  // ── PARSING (the 10s bridge) ──
  if (phase === "parsing") {
    return (
      <Card role="status" className={embedded ? undefined : "bg-surface/60 backdrop-blur-sm"}>
        {waitingForBase && baseFailed ? (
          <div className="space-y-3">
            <p className="flex items-center gap-1.5 text-sm text-warn">
              <AlertTriangle aria-hidden className="size-3.5 shrink-0" /> {t("The current CV could not be read. Load it again before review.")}
            </p>
            <Button type="button" variant="secondary" size="sm" onClick={() => void acceptCurrentFile()}>
              {t("Load the current CV")}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <Loader2 aria-hidden className="size-4 text-brand-text motion-safe:animate-spin" />
              <span className={`${instrumentSerif.className} text-lg text-foreground`}>{trace || t("Reading your CV…")}</span>
            </div>
            <p className="mt-3 text-xs text-muted">{t("Converting to Markdown with your configured AI CLI…")}</p>
            {md && (
              <motion.div
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={listItem.transition}
                className="mt-4 max-h-40 overflow-hidden rounded-xl border border-border bg-surface/40 p-3 text-2xs text-faint"
              >
                {md.slice(0, 400)}…
              </motion.div>
            )}
          </>
        )}
      </Card>
    );
  }

  // ── REVIEW (propose → confirm) ──
  return (
    <Card className={embedded ? "relative" : "relative bg-surface/60 backdrop-blur-sm"}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <FileText aria-hidden className="size-4 text-brand-text" />
        <h3 className={`${instrumentSerif.className} text-lg text-foreground`}>{t("Here's your CV — review and save")}</h3>
        {readiness && (
          <Badge
            tone={readiness.scoreable ? "good" : "warn"}
            className="ml-auto inline-flex items-center gap-1 text-2xs font-medium"
          >
            {readiness.scoreable ? <Check aria-hidden className="size-3" /> : <AlertTriangle aria-hidden className="size-3" />}
            {readiness.scoreable ? t("Ready to match") : t("A bit thin")}
          </Badge>
        )}
      </div>
      {readiness?.hint && <p className="mb-2 text-xs text-warn">{readiness.hint}</p>}
      <AnimatePresence initial={false} mode="popLayout">
        {saveErr && (
          <motion.div key="save-err" {...listItem} className="mb-2 space-y-2">
            <p role="alert" className="flex items-center gap-1.5 text-xs text-bad-text">
              <AlertTriangle aria-hidden className="size-3.5 shrink-0" /> {saveErr}
            </p>
            {(conflict || !baseReady) && (
              <Button type="button" variant="secondary" size="sm" onClick={() => void acceptCurrentFile()}>
                {t("Use the CV file as it is now")}
              </Button>
            )}
          </motion.div>
        )}
      </AnimatePresence>
      <div className="grid gap-3 md:grid-cols-2">
        {/* Editor pane keeps the preview's inset radius so the pair reads as one split view. */}
        <Textarea
          aria-label={t("Imported CV Markdown")}
          mono
          value={md}
          disabled={phase === "saving"}
          onChange={(e) => setMd(e.target.value)}
          className="h-72 resize-none rounded-xl bg-surface/40 p-3 text-xs leading-relaxed"
        />
        <div
          tabIndex={0}
          role="region"
          aria-label="CV preview"
          className="report-prose h-72 max-w-none overflow-y-auto [&_p]:whitespace-pre-line rounded-xl border border-border bg-surface/40 p-3 text-sm focus-ring"
        >
          <ReactMarkdown remarkPlugins={[remarkGfm]} {...noMarkdownImages}>{md}</ReactMarkdown>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button type="button" size="lg" onClick={save} loading={phase === "saving"}>
          {phase !== "saving" && <Check aria-hidden className="size-4" />}
          {variant === "editor" ? t("Update cv.md") : embedded ? t("Save CV") : t("Save & find my matches")}
        </Button>
        <Button type="button" variant="ghost" disabled={phase === "saving"} onClick={startOver} className="text-muted">
          <RotateCcw aria-hidden className="size-3.5" /> {t("Start over")}
        </Button>
        <span className="ml-auto inline-flex items-center gap-1 text-2xs text-faint">
          <Lock aria-hidden className="size-3" /> {variant === "editor" ? t("Save updates cv.md and backs up the previous version") : t("Nothing is saved until you click Save.")}
        </span>
      </div>
    </Card>
  );
}
