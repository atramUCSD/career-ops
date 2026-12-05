"use client";

import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { SkillGaps } from "@/components/skill-gaps";
import remarkGfm from "remark-gfm";
import { noMarkdownImages } from "@/lib/markdown-options.mjs";
import { Check, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/field";
import { CvIngest } from "@/components/cv/cv-ingest";
import {
  cvSaveUsesKeepalive,
  draftChange,
  draftFromStore,
  editorReducer,
  editorStatus,
  initialEditor,
  followUpJob,
  saveFollowUp,
  shouldSave,
} from "@/lib/cv-editor-state.mjs";
import { useT } from "@/components/i18n-provider";
import { rich } from "@/lib/i18n/rich";

const DRAFT_KEY = "career-ops.cv-draft";
const AUTOSAVE_MS = 600;

function readDraft() {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    return draftFromStore(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** `footer` renders under the editor, inside the page container (the /cv page passes the latest hiring-panel run). */
export function CvEditor({ footer }: { footer?: React.ReactNode }) {
  const t = useT();
  const [state, dispatch] = useReducer(editorReducer, initialEditor());
  const [importing, setImporting] = useState(false);
  const [importSaving, setImportSaving] = useState(false);
  const stateRef = useRef(state);
  const snapshotPriorRef = useRef(true);
  const runningRef = useRef(false);
  const pendingRef = useRef<{ text: string; keepalive: boolean } | null>(null);
  useLayoutEffect(() => {
    stateRef.current = state;
    if (state.snapshotPrior) snapshotPriorRef.current = true;
  }, [state]);

  const pump = useCallback((confirmed?: { content: string; exists: boolean }) => {
    if (runningRef.current) return;
    const job = pendingRef.current;
    const current = stateRef.current;
    const base = confirmed ?? { content: current.saved, exists: current.exists };
    if (!job || current.phase !== "ready" || job.text !== current.content || job.text === base.content) {
      pendingRef.current = null;
      return;
    }
    pendingRef.current = null;
    runningRef.current = true;
    const snapshot = job.text;
    const backup = snapshotPriorRef.current;
    const expected = { content: base.content, exists: base.exists };
    dispatch({ type: "save-start", content: snapshot });
    const payload = { content: snapshot, backup, expected };
    fetch("/api/cv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: cvSaveUsesKeepalive(job.keepalive, payload),
    })
      .then(async (res) => {
        runningRef.current = false;
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          dispatch({
            type: "save-failed",
            content: snapshot,
            error: body.error || t("Could not save. Your text is still in this tab."),
            conflict: res.status === 409,
          });
          return;
        }
        if (backup) snapshotPriorRef.current = false;
        dispatch({ type: "save-ok", content: snapshot });
        window.dispatchEvent(new CustomEvent("co-cv-saved"));
        const follow = saveFollowUp(stateRef.current, snapshot);
        if (follow) {
          pendingRef.current = followUpJob(job, pendingRef.current, follow.text);
          pump(follow.expected);
        }
      })
      .catch(() => {
        runningRef.current = false;
        dispatch({
          type: "save-failed",
          content: snapshot,
          error: t("Could not save. Your text is still in this tab."),
        });
      });
  }, [t]);

  const startSave = useCallback((keepalive = false) => {
    const current = stateRef.current;
    if (current.phase !== "ready" || current.content === current.saved) return;
    pendingRef.current = { text: current.content, keepalive };
    pump();
  }, [pump]);

  useEffect(() => {
    let live = true;
    fetch("/api/cv")
      .then(async (res) => {
        if (!res.ok) throw new Error("load failed");
        return res.json() as Promise<{ content?: unknown; exists?: unknown }>;
      })
      .then((data) => {
        if (!live) return;
        dispatch({
          type: "loaded",
          content: typeof data.content === "string" ? data.content : "",
          exists: data.exists === true,
          draft: readDraft(),
        });
      })
      .catch(() => {
        if (!live) return;
        dispatch({
          type: "load-failed",
          error: t("The CV could not be loaded. Reload the page before editing, so an empty page cannot replace it."),
        });
      });
    return () => {
      live = false;
    };
  }, [t]);

  useEffect(() => {
    const draft = draftChange(state);
    if (draft === undefined) return;
    try {
      if (!draft) sessionStorage.removeItem(DRAFT_KEY);
      else sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
    }
  }, [state]);

  useEffect(() => {
    const flush = () => startSave(true);
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [startSave]);

  useEffect(() => {
    if (importing || !shouldSave(state)) return;
    const timer = setTimeout(() => startSave(false), AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [state, startSave, importing]);

  const status = editorStatus(state);

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl tracking-tight text-landing">{t("CV editor")}</h1>
          <p className="mt-1 text-sm text-muted">
            {rich(t("Edit <code>cv.md</code> with live preview."), {
              code: (c) => <code className="text-foreground">{c}</code>,
            })}
            {state.phase === "ready" && !state.exists && state.content === "" && (
              <span className="ml-1 text-faint">{t("No cv.md yet — start typing to create it.")}</span>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            disabled={state.phase !== "ready" || importSaving || state.inflight !== null || state.conflict}
            aria-expanded={importing}
            aria-controls="cv-import"
            onClick={() => setImporting(!importing)}
          >
            <Upload aria-hidden className="size-4" /> {importing ? t("Close upload") : t("Upload PDF / TeX")}
          </Button>
          <p role="status" className="text-sm text-muted">
            {status.label}
          </p>
          <Button
            type="button"
            variant={status.canSave && !importing ? "primary" : "secondary"}
            onClick={() => startSave(false)}
            loading={status.label === "Saving"}
            disabled={!status.canSave || importing}
          >
            {status.label === "Saved" && <Check aria-hidden className="size-4" />}
            {t("Save")}
          </Button>
        </div>
      </div>

      {state.error && (
        <p role="alert" className="mt-3 text-sm text-bad-text">
          {state.error}
          {state.conflict && ` ${t("Reloading drops this text, because the file changed.")}`}
        </p>
      )}

      {importing && state.phase === "ready" && !state.conflict && (
        <section id="cv-import" aria-label={t("Import CV")} className="mt-6">
          <p className="mb-3 text-sm text-muted">
            {t("Upload your CV, review the conversion, then update cv.md.")}
            {state.content !== state.saved && ` ${t("Your unsaved edits stay in the editor until you update.")}`}
          </p>
          <CvIngest
            variant="editor"
            onSavingChange={setImportSaving}
            onSaved={(markdown) => {
              if (stateRef.current.conflict) return;
              dispatch({ type: "imported", content: markdown });
              setImporting(false);
              setImportSaving(false);
            }}
          />
        </section>
      )}

      {state.phase === "loading" ? (
        // Same grid and pane heights as the loaded state, so the page does not jump when /api/cv resolves.
        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          <div aria-busy className="min-h-[60vh] lg:h-[70vh] rounded-2xl border border-border bg-surface/50 p-5 text-sm text-muted">
            {t("Loading…")}
          </div>
          <div aria-busy className="min-h-[60vh] lg:h-[70vh] rounded-2xl border border-border bg-surface/50" />
        </div>
      ) : state.phase === "load-error" ? null : (
        <div className="mt-6 grid gap-4 lg:grid-cols-2">
          {/* Editor pane keeps the preview's surface radius and padding so the pair reads as one split view. */}
          <Textarea
            aria-label={t("CV Markdown")}
            mono
            disabled={importing}
            value={state.content}
            onChange={(e) => dispatch({ type: "edit", content: e.target.value })}
            spellCheck={false}
            placeholder="# Your Name&#10;&#10;## Summary&#10;..."
            className="min-h-[60vh] lg:h-[70vh] resize-none rounded-2xl bg-surface/50 p-5 leading-relaxed"
          />
          <Card
            as="article"
            tabIndex={0}
            aria-label="cv.md preview"
            className="report-prose min-h-[60vh] lg:h-[70vh] overflow-auto bg-surface/50 focus-ring [&_p]:whitespace-pre-line"
          >
            {state.content.trim() ? (
              <ReactMarkdown remarkPlugins={[remarkGfm]} {...noMarkdownImages}>{state.content}</ReactMarkdown>
            ) : (
              <p className="text-muted">{t("Preview appears here.")}</p>
            )}
          </Card>
        </div>
      )}

      {/* Below the editor: the gaps are context for what to write next, and they
          belong after the document rather than competing with it. */}
      <SkillGaps />
      {footer}
    </div>
  );
}
