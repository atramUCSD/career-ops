import { PortalsView } from "@/components/portals-view";
import { codeFile, portalsConfigPath, userRoot } from "@/lib/career-ops";
import { watchedCompanies, type WatchedCompany } from "@/lib/portals-config.mjs";
import { loadYamlDoc } from "@/lib/yaml-doc.mjs";
import { getT } from "@/lib/i18n/server";
import { rich } from "@/lib/i18n/rich";

export const dynamic = "force-dynamic";

function readWatched(): { watched: WatchedCompany[]; missing: boolean; error: string | null } {
  // The active profile's file, seeded from the code root's shipped example.
  try {
    const { doc, seeded } = loadYamlDoc(portalsConfigPath(userRoot()), codeFile("templates", "portals.example.yml"));
    return { watched: seeded ? [] : watchedCompanies(doc.toJS()), missing: seeded, error: null };
  } catch (e) {
    return { watched: [], missing: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export default async function PortalsPage() {
  const t = await getT();
  const { watched, missing, error } = readWatched();
  // Name the file the page reads, which CAREER_OPS_PORTALS can move.
  const target = process.env.CAREER_OPS_PORTALS?.trim() ? portalsConfigPath(userRoot()) : "portals.yml";
  return (
    <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24">
      <div className="mb-6">
        <h1 className="font-display text-2xl tracking-tight text-landing">{t("Portals")}</h1>
        <p className="mt-1.5 max-w-xl text-sm text-muted">
          {t("The companies career-ops watches for new roles. Run a health check to catch company boards that have quietly broken — a broken link means that company silently disappears from every future scan.")}
        </p>
        <p className="mt-1.5 text-xs text-faint">
          {rich(t("Backed by <code>portals.yml</code> — edit it directly or ask the assistant."), {
            code: (c) => <code className="text-muted">{c}</code>,
          })}
        </p>
      </div>
      {error && (
        <p role="alert" className="mb-4 rounded-xl border border-bad/40 bg-bad/10 p-3 text-sm text-bad-text">
          {rich(t("Could not read <code>portals.yml</code>: {error}"), {
            code: (c) => <code>{c}</code>,
            error,
          })}
        </p>
      )}
      <PortalsView watched={watched} missing={missing} target={target} />
    </div>
  );
}
