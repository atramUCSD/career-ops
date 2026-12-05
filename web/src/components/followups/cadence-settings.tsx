"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Loader2 } from "lucide-react";
import { PROFILE_CADENCE_KEYS, type ProfileCadenceKey } from "@/lib/followups";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/field";
import { useT } from "@/components/i18n-provider";
import { rich } from "@/lib/i18n/rich";
import type { T } from "@/lib/i18n";

function fieldLabel(t: T, key: ProfileCadenceKey): string {
  switch (key) {
    case "applied_first_days":
      return t("First follow-up");
    case "applied_subsequent_days":
      return t("Between follow-ups");
    case "applied_max_followups":
      return t("Max follow-ups");
    case "responded_initial_days":
      return t("Reply window");
    case "responded_subsequent_days":
      return t("Responded / assessment cadence");
    case "interview_thankyou_days":
      return t("Thank-you note");
  }
}

function fieldHint(t: T, key: ProfileCadenceKey): string {
  switch (key) {
    case "applied_first_days":
      return t("days after applying before the 1st nudge is due");
    case "applied_subsequent_days":
      return t("days between nudges while Applied");
    case "applied_max_followups":
      return t("after this many with no reply the lead goes cold");
    case "responded_initial_days":
      return t("answer a company response within this many days");
    case "responded_subsequent_days":
      return t("days between touches while in Responded or Assessment");
    case "interview_thankyou_days":
      return t("due within this many days of reaching Interview");
  }
}

// Follow-up cadence knobs → config/profile.yml (followup_cadence). Server-
// persisted (unlike the localStorage engine prefs above) because the core
// followup-cadence.mjs reads the same keys — the CLI and the web must agree.

const FIELDS: { key: ProfileCadenceKey; label: string; hint: string }[] = [
  { key: "applied_first_days", label: "First follow-up", hint: "days after applying before the 1st nudge is due" },
  { key: "applied_subsequent_days", label: "Between follow-ups", hint: "days between nudges while Applied" },
  { key: "applied_max_followups", label: "Max follow-ups", hint: "after this many with no reply the lead goes cold" },
  { key: "responded_initial_days", label: "Reply window", hint: "answer a company response within this many days" },
  { key: "responded_subsequent_days", label: "Responded / assessment cadence", hint: "days between touches while in Responded or Assessment" },
  { key: "interview_thankyou_days", label: "Thank-you note", hint: "due within this many days of reaching Interview" },
];

export function CadenceSettings() {
  const router = useRouter();
  const t = useT();
  const [values, setValues] = useState<Record<ProfileCadenceKey, string> | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [toggling, setToggling] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const writePending = useRef(false);

  // On a failed load, do NOT fall back to defaults: the user would see 7/7/2/…
  // with no warning and a Save would overwrite their real profile.yml
  // overrides. Show an error + Retry instead.
  const load = useCallback(() => {
    setLoadError(false);
    fetch("/api/followups/cadence")
      .then((r) => {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then((d) => {
        // `effective` is already defaults+overrides, computed server-side from
        // the CORE's cadenceDefaults (#2369) — no local defaults table to merge
        // in. A key the core didn't supply renders empty rather than as an
        // invented number.
        setEnabled(d?.enabled !== false);
        setRevision(typeof d?.revision === "string" && d.revision ? d.revision : null);
        const eff = (d?.effective ?? {}) as Partial<Record<ProfileCadenceKey, number>>;
        setValues(Object.fromEntries(
          PROFILE_CADENCE_KEYS.map((k) => [k, eff[k] === undefined ? "" : String(eff[k])]),
        ) as Record<ProfileCadenceKey, string>);
      })
      .catch(() => setLoadError(true));
  }, []);
  useEffect(load, [load]);

  const save = async () => {
    if (!values || writePending.current) return;
    const payload: Partial<Record<ProfileCadenceKey, number>> = {};
    for (const k of PROFILE_CADENCE_KEYS) {
      // Number(), not parseInt(): "3.5" and "7abc" must be rejected, not truncated.
      const raw = values[k].trim();
      const n = raw === "" ? Number.NaN : Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        setError(t("\"{field}\" must be a whole number ≥ 0.", { field: fieldLabel(t, k) }));
        return;
      }
      payload[k] = n;
    }
    writePending.current = true;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/followups/cadence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(revision ? { ...payload, revision } : payload),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaved(false);
        setError(typeof j.error === "string" ? j.error : t("Could not save."));
        if (res.status === 409) load();
      } else {
        if (typeof j.revision === "string" && j.revision) setRevision(j.revision);
        setSaved(true);
        setTimeout(() => setSaved(false), 2000);
      }
    } catch {
      setError(t("Could not save."));
    }
    writePending.current = false;
    setSaving(false);
  };

  const toggle = async (next: boolean) => {
    if (writePending.current) return;
    writePending.current = true;
    setToggling(true);
    setError(null);
    try {
      const res = await fetch("/api/followups/cadence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Same revision check as save(). Without it a stale toggle skips the
        // conflict check, and a toggle that lands leaves the form holding the
        // old revision, so the next cadence save is refused.
        body: JSON.stringify(revision ? { enabled: next, revision } : { enabled: next }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof j.error === "string" ? j.error : t("Could not save."));
        if (res.status === 409) load();
      } else {
        if (typeof j.revision === "string" && j.revision) setRevision(j.revision);
        setEnabled(next);
        // The nav is rendered on the server from the same setting. A router
        // refresh re-renders it without unloading running jobs.
        router.refresh();
      }
    } catch {
      setError(t("Could not save."));
    }
    writePending.current = false;
    setToggling(false);
  };

  return (
    <section>
      <h2 className="mt-8 mb-3 eyebrow text-xs font-semibold text-muted">{t("Follow-up cadence")}</h2>
      <Card inset>
        <p className="text-xs leading-relaxed text-faint">
          {rich(t("When the <b>Follow-ups</b> tracker nudges you. Saved to <code>config/profile.yml</code> — the CLI uses the same values."), {
            b: (c) => <span className="text-muted">{c}</span>,
            code: (c) => <span className="font-mono text-muted">{c}</span>,
          })}
        </p>
        {loadError ? (
          <div className="mt-3 text-sm text-muted">
            <p role="alert" className="text-bad-text">
              {rich(t("Couldn't read your current cadence settings — not showing defaults, to avoid overwriting real values in <code>config/profile.yml</code>."), {
                code: (c) => <span className="font-mono">{c}</span>,
              })}
            </p>
            <Button type="button" variant="secondary" size="sm" onClick={load} className="mt-2">
              {t("Retry")}
            </Button>
          </div>
        ) : values === null ? (
          <div className="mt-3 flex items-center gap-2 text-sm text-muted">
            <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" /> {t("Loading…")}
          </div>
        ) : (
          <>
            <label className="mt-4 flex items-center gap-2 text-sm font-medium text-foreground">
              <input
                type="checkbox"
                checked={enabled}
                disabled={toggling || saving}
                onChange={(e) => toggle(e.target.checked)}
                className="size-4 accent-brand focus-ring"
              />
              {t("Track follow-ups")}
              {toggling && <Loader2 aria-hidden className="size-3.5 motion-safe:animate-spin" />}
            </label>
            <p className="mt-0.5 text-xs text-faint">
              {rich(t("Off hides the Follow-ups page and stops scheduling follow-up dates. Saved as <code>follow_ups.enabled</code>."), {
                code: (c) => <span className="font-mono text-muted">{c}</span>,
              })}
            </p>
            {enabled && (
              <>
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  {FIELDS.map((f) => (
                    <Input
                      key={f.key}
                      label={fieldLabel(t, f.key)}
                      hint={fieldHint(t, f.key)}
                      type="number"
                      min={0}
                      step={1}
                      value={values[f.key]}
                      onChange={(e) => setValues((v) => (v ? { ...v, [f.key]: e.target.value } : v))}
                      className="w-24 tabular-nums"
                    />
                  ))}
                </div>
                <Button type="button" variant="secondary" size="sm" onClick={save} loading={saving} disabled={toggling} className="mt-4">
                  {saved && <Check aria-hidden className="size-3.5 text-brand-text" />}
                  {saved ? t("Saved") : t("Save cadence")}
                </Button>
              </>
            )}
            {error && (
              <p role="alert" className="mt-3 text-xs text-bad-text">
                {error}
              </p>
            )}
          </>
        )}
      </Card>
    </section>
  );
}
