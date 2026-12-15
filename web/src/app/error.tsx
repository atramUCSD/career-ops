"use client";

import { FileWarning } from "lucide-react";
import { PageFrame } from "@/components/page-frame";

// The readers throw on anything but a missing file (AGENTS.md: missing is not
// corrupt), so a locked or unparseable data file lands here instead of Next's
// bare error page. Production hides the message; the digest matches the
// server log line.
export default function RootError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <PageFrame className="max-w-3xl">
      <div className="mt-8 flex gap-3 rounded-2xl border border-border bg-surface/30 p-5">
        <FileWarning className="mt-1 size-5 shrink-0 text-faint" />
        <div>
          <h1 className="font-display text-2xl tracking-tight text-landing">This page could not read your data</h1>
          <p className="mt-2 text-sm text-muted">
            A file under <code className="text-foreground">data/</code> exists but could not be opened or parsed. Common
            causes are a sync app or editor holding <code className="text-foreground">applications.md</code> or{" "}
            <code className="text-foreground">pipeline.md</code>, or a hand edit that broke a table row.
          </p>
          {error.digest && <p className="mt-3 font-mono text-xs text-faint">Error digest {error.digest}</p>}
          <button
            type="button"
            onClick={() => retry()}
            className="mt-4 inline-flex items-center justify-center rounded-full border border-border px-3 py-1 text-xs font-medium text-muted transition-colors hover:border-brand/40 hover:text-brand-text max-sm:min-h-[44px]"
          >
            Try again
          </button>
        </div>
      </div>
    </PageFrame>
  );
}
