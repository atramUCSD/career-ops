"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Trash2, Loader2 } from "lucide-react";
import { useT } from "@/components/i18n-provider";

// disc#9: remove a bogus tracker row (e.g. a job marked Evaluated after the CLI
// errored mid-run). Hard delete via the core write-gate (/api/tracker/delete →
// tracker.mjs delete), behind a confirm. The soft option (status → Discarded) lives
// in StatusSelect and stays for real-but-passed applications.
export function DeleteFromTracker({ n }: { n: string }) {
  const router = useRouter();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [orphan, setOrphan] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function openConfirm() {
    setOpen(true);
    setErr("");
    setOrphan(null);
    try {
      const r = await fetch("/api/tracker/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n, dryRun: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || t("This row can’t be removed."));
        return;
      }
      setOrphan(d.orphanReport ?? null);
    } catch {
      setErr(t("Couldn’t reach the tracker."));
    }
  }

  async function confirmDelete() {
    setBusy(true);
    setErr("");
    try {
      const r = await fetch("/api/tracker/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ n }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setErr(d.error || t("Delete failed."));
        setBusy(false);
        return;
      }
      // Row is gone — leave the (now-orphaned) report page for the pipeline.
      router.push("/pipeline");
      router.refresh();
    } catch {
      setErr(t("Delete failed."));
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <Button variant="danger-ghost" size="sm" onClick={openConfirm} className="border border-border hover:border-bad/50">
        <Trash2 aria-hidden className="size-3.5" /> {t("Remove from tracker")}
      </Button>
    );
  }

  return (
    <Card inset tone="bad" role="group" aria-label={`Remove application #${n}`} className="text-xs">
      <p className="font-medium text-foreground">{t("Permanently remove application #{n} from your tracker?", { n })}</p>
      <p className="mt-1 text-muted">
        {t("This can’t be undone.")}{orphan ? ` ${t("Its report file ({file}) is left on disk.", { file: orphan })}` : ""}
      </p>
      {err && (
        <p role="alert" className="mt-1.5 text-bad-text">
          {err}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <Button variant="danger" size="sm" loading={busy} onClick={confirmDelete}>
          {!busy && <Trash2 aria-hidden className="size-3.5" />} {t("Delete")}
        </Button>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => setOpen(false)}>
          {t("Cancel")}
        </Button>
      </div>
    </Card>
  );
}
