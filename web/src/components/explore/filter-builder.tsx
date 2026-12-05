"use client";

import { useState } from "react";
import { X, Ban, Clock, MapPin, ChevronDown, SlidersHorizontal } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { ATS_LABEL, ATS_SOURCES, cleanChips, type AtsSource, type EmployerSource, type ExploreFilters } from "@/lib/explore";
import { commitsOnPaste, commitsOnType, splitChipText } from "@/lib/chip-text.mjs";
import { CHINA_PRESET, CHINA_SOURCES, EMPLOYER_LABEL } from "@/lib/employer-preset.mjs";
import { useT } from "@/components/i18n-provider";
import type { T } from "@/lib/i18n";

function translateRecency(t: T, label: string): string {
  switch (label) {
    case "24h":
      return t("24h");
    case "3d":
      return t("3d");
    case "7d":
      return t("7d");
    case "14d":
      return t("14d");
    case "30d":
      return t("30d");
    default:
      return label;
  }
}

const RECENCY = [
  { label: "24h", days: 1 },
  { label: "3d", days: 3 },
  { label: "7d", days: 7 },
  { label: "14d", days: 14 },
  { label: "30d", days: 30 },
];

const STYLE = `
.co-fb__chip{display:inline-flex;align-items:center;gap:.375rem;border-radius:999px;padding:.125rem .5rem;font-size:.875rem;line-height:1.2;border:1px solid transparent}
.co-fb__chip button{display:inline-flex;align-items:center;opacity:.6;transition:opacity .15s}
.co-fb__chip button:hover{opacity:1}
.co-fb__chip.inc{color:var(--brand-text);background:color-mix(in srgb,var(--brand) 11%,transparent);border-color:color-mix(in srgb,var(--brand) 26%,transparent)}
.co-fb__field{display:flex;flex-wrap:wrap;gap:.375rem;align-items:center;min-height:2.25rem;padding:.25rem .375rem;border-radius:.375rem}
.co-fb__field input{flex:1;min-width:7rem;background:transparent;border:none;outline:none;font-size:.875rem;color:inherit}
.co-fb__field input::placeholder{color:var(--faint)}
@media (max-width:639px){.co-fb__chip button{align-items:center;justify-content:center;min-width:32px;min-height:32px;margin:-.5rem -.5rem -.5rem -.25rem}.co-fb__field{min-height:44px;row-gap:.75rem}.co-fb__field input{min-height:32px}}
@media (pointer:coarse){.co-fb__field input{font-size:16px}}
`;

function KeywordField({
  values,
  tone,
  placeholder,
  ariaLabel,
  describedBy,
  onChange,
}: {
  values: string[];
  tone: "inc" | "exc";
  placeholder: string;
  ariaLabel: string;
  describedBy?: string;
  onChange: (v: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const t = useT();
  // Split only on UNAMBIGUOUS item separators (comma / newline / semicolon) — never
  // bare spaces, which are legitimate inside multi-word entries ("AI platform",
  // "New York", "Costa Rica"). A space-only paste stays one chip on purpose (#1147).
  // An entry in double quotes keeps its separators: "Portland, OR" is one chip (#7424).
  const commit = (text: string) => {
    const next = cleanChips([...values, ...splitChipText(text)]);
    onChange(next);
    setDraft("");
  };
  return (
    <div className="co-fb__field border border-control-border bg-surface field-focus-within">
      {values.map((v) => (
        <span key={v} className={cn("co-fb__chip", tone === "inc" ? "inc" : "border-border bg-surface-muted text-muted")}>
          {tone === "exc" && <Ban aria-hidden className="size-3 opacity-70" />}
          {v}
          <button type="button" aria-label={t("Remove {value}", { value: v })} onClick={() => onChange(values.filter((x) => x !== v))} className="rounded-full focus-ring">
            <X aria-hidden className="size-3" />
          </button>
        </span>
      ))}
      <input
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        value={draft}
        onChange={(e) => {
          const val = e.target.value;
          if (commitsOnType(val)) commit(val);
          else setDraft(val);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && draft.trim()) {
            e.preventDefault();
            commit(draft);
          } else if (e.key === "Backspace" && !draft && values.length) {
            onChange(values.slice(0, -1));
          }
        }}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData("text");
          const merged = draft + text;
          // Only commit to chips when the paste contains item separators
          // outside quotes. A plain-text paste (e.g. pasting "-EMEA" after
          // typing "Remote") stays in the input field so the user can keep editing.
          if (commitsOnPaste(merged)) commit(merged);
          else setDraft(merged);
        }}
        onBlur={() => draft.trim() && commit(draft)}
        placeholder={values.length ? "" : placeholder}
      />
    </div>
  );
}

// A comma ends an entry unless the entry is quoted (#7424). The placeholder shows
// that only while a box is empty, so the rule is also stated under the boxes, and
// each location box names its hint in aria-describedby so a screen reader reads it.
const QUOTE_HINT_CITY = "explore-quote-hint-city";
const QUOTE_HINT_MORE = "explore-quote-hint-more";

function QuoteHint({ id }: { id: string }) {
  const t = useT();
  return <p id={id} className="mt-1.5 text-2xs text-faint">{t("An entry with a comma goes in double quotes: \"Portland, OR\".")}</p>;
}

export function FilterBuilder({
  filters,
  onChange,
  seededFrom = [],
  disabled = false,
}: {
  filters: ExploreFilters;
  onChange: (f: ExploreFilters) => void;
  seededFrom?: string[];
  disabled?: boolean;
}) {
  const employer = filters.preset === CHINA_PRESET;
  const [advanced, setAdvanced] = useState(false);
  const t = useT();
  const set = (patch: Partial<ExploreFilters>) => onChange({ ...filters, ...patch });
  const toggleAts = (a: AtsSource) => {
    const has = filters.ats.includes(a);
    const next = has ? filters.ats.filter((x) => x !== a) : [...filters.ats, a];
    set({ ats: next.length ? next : filters.ats });
  };

  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-4">
      <style>{STYLE}</style>

      <fieldset>
        <legend className="mb-1.5 text-sm font-medium text-foreground">{t("Discovery sources")}</legend>
        <div className="flex flex-wrap gap-4 text-sm">
          <label className="inline-flex items-center gap-2 max-sm:min-h-11">
            <input type="radio" name="explore-preset" className="size-4 accent-brand focus-ring" checked={!employer} onChange={() => set({ preset: undefined })} />
            {t("Public ATS network")}
          </label>
          <label className="inline-flex items-center gap-2 max-sm:min-h-11">
            <input
              type="radio"
              name="explore-preset"
              className="size-4 accent-brand focus-ring"
              checked={employer}
              onChange={() => set({ preset: CHINA_PRESET, employers: [...CHINA_SOURCES] as EmployerSource[] })}
            />
            {t("China employer preset")}
          </label>
        </div>
      </fieldset>

      {employer && (
        <Card inset>
          <fieldset aria-describedby="employer-scope employer-selection">
            <legend className="mb-2 text-sm font-medium text-foreground">{t("Employers")}</legend>
            <div className="flex flex-wrap gap-4">
              {CHINA_SOURCES.map((id) => (
                <label key={id} className="inline-flex items-center gap-2 text-sm max-sm:min-h-11">
                  <input
                    type="checkbox"
                    className="size-4 accent-brand focus-ring rounded"
                    checked={filters.employers?.includes(id as EmployerSource) ?? false}
                    onChange={(e) =>
                      set({
                        employers: e.target.checked
                          ? [...(filters.employers ?? []), id as EmployerSource]
                          : (filters.employers ?? []).filter((x) => x !== id),
                      })
                    }
                  />
                  {EMPLOYER_LABEL[id as keyof typeof EMPLOYER_LABEL]}
                </label>
              ))}
            </div>
            <p id="employer-selection" className="mt-2 text-xs text-muted">
              {filters.employers?.length ? t("Only selected employers will be scanned.") : t("Select at least one employer to start a scan.")}
            </p>
            <p id="employer-scope" className="mt-2 text-xs text-muted">
              {t("Employer selection does not guarantee mainland-China, technical or experienced-hire eligibility. Check the original JD. Role and location terms are optional; unknown locations may remain, and remote titles may match. Locations are term filters, not eligibility checks. No posting-date cutoff applies. Other ATS filters are inactive for this preset. Coverage is limited to 10 pages per employer; limits or source problems are reported as incomplete.")}
            </p>
          </fieldset>
        </Card>
      )}

      <Field label={t("Roles to find")} hint={filters.positive.length === 0 ? (employer ? t("empty = all titles") : t("empty = every fresh posting")) : undefined}>
        <KeywordField values={filters.positive} tone="inc" placeholder={t("AI platform, ML infrastructure, staff engineer…")} ariaLabel={t("Roles to find")} onChange={(v) => set({ positive: v })} />
        {!employer && seededFrom.length > 0 && filters.positive.length > 0 && (
          <p className="mt-1.5 text-xs text-faint">{t("Seeded from your {sources} — edit freely.", { sources: seededFrom.join(" + ") })}</p>
        )}
      </Field>

      {!employer && (
        <Field label={t("Exclude")}>
          <KeywordField values={filters.negative} tone="exc" placeholder={t("manager, sales, contract…")} ariaLabel={t("Exclude")} onChange={(v) => set({ negative: v })} />
        </Field>
      )}

      <Field
        label={
          <span className="inline-flex items-center gap-1.5">
            <MapPin aria-hidden className="size-3.5 text-muted" /> {t("City or location")}
          </span>
        }
        hint={t("matches any city, region, country, or Remote")}
      >
        <KeywordField
          values={filters.allow}
          tone="inc"
          placeholder={t("Toronto, \"Portland, OR\", Remote…")}
          ariaLabel={t("City or location")}
          describedBy={QUOTE_HINT_CITY}
          onChange={(v) => set({ allow: v })}
        />
        <QuoteHint id={QUOTE_HINT_CITY} />
      </Field>

      {!employer && (
      <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
        <div className="min-w-[18rem] max-sm:min-w-0">
          <Field
            label={
              <span className="inline-flex items-center gap-1.5">
                <Clock aria-hidden className="size-3.5 text-muted" /> {t("Posted within")}
              </span>
            }
            hint={t("postings published in this window")}
          >
            <div role="group" aria-label={t("Posted within")} className="inline-flex rounded-xl border border-border bg-surface p-0.5">
              {RECENCY.map((r) => (
                <button
                  key={r.days}
                  type="button"
                  aria-pressed={filters.sinceDays === r.days}
                  onClick={() => set({ sinceDays: r.days })}
                  className={cn(
                    "rounded-md h-7 px-2 text-xs font-medium focus-ring transition-colors duration-150 ease-out max-sm:min-h-11",
                    filters.sinceDays === r.days ? "bg-brand-soft text-brand-text" : "text-muted hover:text-foreground",
                  )}
                >
                  {translateRecency(t, r.label)}
                </button>
              ))}
            </div>
          </Field>
        </div>

        <Field label={t("Sources")} hint={filters.ats.length === 0 ? t("pick at least one") : undefined}>
          <div role="group" aria-label={t("Sources")} className="flex flex-wrap gap-1.5">
            {ATS_SOURCES.map((a) => {
              const on = filters.ats.includes(a);
              return (
                <Button
                  key={a}
                  type="button"
                  size="sm"
                  variant={on ? "soft" : "secondary"}
                  aria-pressed={on}
                  onClick={() => toggleAts(a)}
                  className={cn(!on && "text-muted hover:text-foreground")}
                >
                  {ATS_LABEL[a]}
                </Button>
              );
            })}
          </div>
        </Field>
      </div>
      )}

      {!employer && (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={advanced}
        onClick={() => setAdvanced((v) => !v)}
        className="-ml-2 text-muted"
      >
        <SlidersHorizontal aria-hidden className="size-3.5" />
        {t("More location controls & scan depth")}
        <ChevronDown aria-hidden className={cn("size-3.5 motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out", advanced && "rotate-180")} />
      </Button>
      )}

      {!employer && advanced && (
        <Card inset className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("Always include")} hint={t("rescues a multi-location posting")}>
              <KeywordField values={filters.alwaysAllow} tone="inc" placeholder={t("Toronto…")} ariaLabel={t("Always include")} describedBy={QUOTE_HINT_MORE} onChange={(v) => set({ alwaysAllow: v })} />
            </Field>
            <Field label={t("Exclude locations")} hint={t("unless Always include also matches")}>
              <KeywordField values={filters.block} tone="exc" placeholder={t("India…")} ariaLabel={t("Exclude locations")} describedBy={QUOTE_HINT_MORE} onChange={(v) => set({ block: v })} />
            </Field>
          </div>
          <Field label={t("Never include")} hint={t("hard reject — overrides Always include")}>
            <KeywordField values={filters.blockHard} tone="exc" placeholder={t("USA, Brazil…")} ariaLabel={t("Never include")} describedBy={QUOTE_HINT_MORE} onChange={(v) => set({ blockHard: v })} />
            <QuoteHint id={QUOTE_HINT_MORE} />
          </Field>
          <Field label={t("Scan depth")} hint={t("{n} companies / source", { n: filters.limitPerAts })}>
            <input
              type="range"
              aria-label={t("Scan depth")}
              min={50}
              max={500}
              step={50}
              value={filters.limitPerAts}
              onChange={(e) => set({ limitPerAts: Number(e.target.value) })}
              className="w-full rounded-md accent-brand focus-ring"
            />
          </Field>
        </Card>
      )}
    </fieldset>
  );
}
