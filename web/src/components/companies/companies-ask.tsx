"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MessageSquare, Square } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Textarea } from "@/components/ui/field";
import { CostBadge } from "@/components/cost/cost-badge";
import { noMarkdownImages } from "@/lib/markdown-options.mjs";
import { postNdjsonXhr } from "@/lib/post-ndjson-xhr.mjs";
import { resolveCliId } from "@/lib/saved-cli";

const MAX_KEYS = 60;
const SUGGESTIONS = [
  "Who competes with whom here?",
  "Which are growing or recently funded?",
  "Rank these by stability and runway",
  "Which fit my target roles best?",
];

type Turn = { id: number; q: string; a: string; steps: string[]; notes: string[]; error?: string; costUsd?: number; running?: boolean };
type AskEvent = { type?: string; text?: string; name?: string; label?: string; msg?: string; costUsd?: number };

export function toolLabel(name: unknown): string {
  const n = String(name ?? "");
  if (/search/i.test(n)) return "Searching the web…";
  if (/fetch/i.test(n)) return "Reading a page…";
  return n ? `Using ${n}…` : "Working…";
}

// Answers are web research run through the user's own CLI: rendered with images
// off (a remote image would phone home) and links opened outside the app.
const markdownLinks = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-brand-text underline underline-offset-2">
      {children}
    </a>
  ),
};

export function CompaniesAsk({ keys, names }: { keys: string[]; names: string[] }) {
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [noCli, setNoCli] = useState(false);
  const [announce, setAnnounce] = useState("");
  const abort = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const nextId = useRef(0);
  const running = turns[0]?.running ?? false;
  const sent = keys.slice(0, MAX_KEYS);

  // Leaving the page stops the run: nothing would read the answer, so it would only spend tokens.
  useEffect(() => () => abort.current?.abort(), []);

  const ask = async () => {
    const q = question.trim();
    // A ref, not `running`: a second submit during the CLI lookup lands before the turn exists.
    if (!q || busy.current || sent.length === 0) return;
    busy.current = true;
    try {
      await run(q);
    } finally {
      busy.current = false;
    }
  };

  const run = async (q: string) => {
    const cliId = await resolveCliId();
    setNoCli(!cliId);
    if (!cliId) return;
    const ctl = new AbortController();
    abort.current = ctl;
    const id = nextId.current++;
    const update = (fn: (t: Turn) => Turn) => setTurns((ts) => ts.map((t) => (t.id === id ? fn(t) : t)));
    setTurns((ts) => [{ id, q, a: "", steps: [], notes: [], running: true }, ...ts].slice(0, 5));
    setQuestion("");
    setAnnounce("");
    let error = "";
    try {
      const { status, errorBody } = await postNdjsonXhr("/api/companies/ask", { question: q, keys: sent, cliId }, (raw) => {
        const ev = raw as AskEvent;
        if (ev.type === "text" && ev.text) update((t) => ({ ...t, a: t.a + ev.text }));
        else if (ev.type === "tool") update((t) => ({ ...t, steps: [...t.steps, toolLabel(ev.name)] }));
        else if (ev.type === "status" && ev.label) update((t) => ({ ...t, notes: [...t.notes, ev.label!] }));
        else if (ev.type === "done") update((t) => ({ ...t, costUsd: ev.costUsd }));
        else if (ev.type === "error") error = ev.msg || "The question failed";
      }, ctl.signal);
      if (status >= 400) error = (errorBody as { error?: string } | null)?.error || `HTTP ${status}`;
    } catch (e) {
      error = e instanceof Error && e.name === "AbortError" ? "Stopped" : "Connection lost";
    }
    if (abort.current === ctl) abort.current = null;
    update((t) => ({ ...t, running: false, error: error || undefined }));
    // Errors announce themselves (role="alert"); a finished answer gets one line, not every streamed fragment.
    if (!error) setAnnounce("Answer ready");
  };

  return (
    <section className="frost rounded-xl p-4" aria-labelledby="companies-ask-title">
      <h2 id="companies-ask-title" className="mb-3 flex items-center gap-1.5 eyebrow text-xs font-semibold text-muted">
        <MessageSquare aria-hidden className="size-3.5" /> Ask about these companies
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
        className="space-y-2"
      >
        <Textarea
          aria-label="Question about the companies"
          value={question}
          maxLength={2000}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void ask();
            }
          }}
          placeholder="Ask something about the companies in view…"
          className="min-h-16"
        />
        <div className="flex flex-wrap gap-1.5">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setQuestion(s)}
              className="rounded-md border border-border px-2 py-0.5 text-xs text-muted transition-colors duration-150 ease-out hover:text-foreground focus-ring max-sm:min-h-11"
            >
              {s}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <Button type="button" variant="secondary" size="sm" onClick={() => abort.current?.abort()}>
              <Square aria-hidden className="size-3.5" /> Stop
            </Button>
          ) : (
            <Button type="submit" size="sm" disabled={!question.trim() || sent.length === 0}>
              Ask
            </Button>
          )}
          <CostBadge kind="spend" size="xs" />
          <span className="text-xs text-muted" title={names.slice(0, MAX_KEYS).join(", ")}>
            {keys.length > MAX_KEYS
              ? `Asking about the first ${MAX_KEYS} of ${keys.length} companies in the table`
              : `Asking about ${keys.length} ${keys.length === 1 ? "company" : "companies"}`}
          </span>
        </div>
        {noCli && (
          <p className="text-xs text-muted">
            Pick an AI CLI in Config first.{" "}
            <Link href="/config" className={buttonVariants({ variant: "soft", size: "sm" })}>
              Open Config
            </Link>
          </p>
        )}
      </form>

      <p role="status" className="sr-only">{announce}</p>
      {turns.length > 0 && (
        <ol className="mt-4 space-y-4">
          {turns.map((t) => (
            <li key={t.id} aria-busy={t.running || undefined} className="border-t border-border pt-3">
              <p className="text-sm font-medium text-foreground">{t.q}</p>
              {t.notes.map((n, k) => <p key={k} className="mt-1 text-xs text-muted">{n}</p>)}
              {t.steps.length > 0 && t.running && <p className="mt-1 text-xs text-muted">{t.steps.at(-1)}</p>}
              {t.a ? (
                <div className="report-prose mt-2 text-sm">
                  <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownLinks} {...noMarkdownImages}>{t.a}</ReactMarkdown>
                </div>
              ) : (
                t.running && <p className="mt-2 text-xs text-muted">Thinking…</p>
              )}
              {t.error && <p role="alert" className="mt-2 text-xs text-bad-text">{t.error}</p>}
              {!t.running && t.a && (
                <p className="mt-2 text-xs text-muted">
                  Drawn from a web search, unverified and possibly stale.
                  {typeof t.costUsd === "number" && ` · about $${t.costUsd.toFixed(2)}`}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
