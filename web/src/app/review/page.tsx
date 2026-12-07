import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveCodeRoot } from "@/lib/core/code-root.mjs";
import { coreModule, findReportFile, readApplications, rootScript, spawnEnv, userRoot } from "@/lib/career-ops";
import { readReviewPacket } from "@/lib/apply/review-packet.mjs";
import { panelRunsByReport, type PanelRun } from "@/lib/core/hiring-panel";
import { matchClaims, reviewDelta } from "@/lib/review-diff.mjs";
import { ReviewQueue, type ReviewItem, type ReviewPacket } from "./review-queue";

export const dynamic = "force-dynamic"; // always read fresh local files

const execFileAsync = promisify(execFile);

type Claim = { story: string; claim: string; bucket: "derived-unverified" | "user-cannot-confirm" };

/** Claims a human must not approve on autopilot: the derived-unverified and
 *  user-cannot-confirm buckets of the core's zero-LLM provenance checker.
 *  Missing/old checkout or a parse failure degrades to "no flags", never a 500. */
async function uncertainClaims(): Promise<Claim[]> {
  const script = rootScript("story-provenance-check");
  if (!fs.existsSync(script)) return [];
  try {
    // The checker's defaults are cwd-relative with no env override, so the
    // active user layer's files are named explicitly.
    const root = userRoot();
    const args = [script, "--story-bank", path.join(root, "interview-prep", "story-bank.md"), "--cv", path.join(root, "cv.md")];
    const { stdout } = await execFileAsync(process.execPath, args, {
      cwd: resolveCodeRoot(process.cwd(), process.env),
      env: await spawnEnv(),
      timeout: 15_000,
      windowsHide: true,
    });
    const r = JSON.parse(stdout);
    const tag = (items: unknown, bucket: Claim["bucket"]): Claim[] =>
      Array.isArray(items)
        ? items
            .filter((c): c is { story?: string; claim: string } => typeof c?.claim === "string")
            .map((c) => ({ story: c.story ?? "", claim: c.claim, bucket }))
        : [];
    return [...tag(r.derivedUnverified, "derived-unverified"), ...tag(r.userCannotConfirm, "user-cannot-confirm")];
  } catch {
    return [];
  }
}

type ArtifactsModule = {
  applicationArtifactPaths: (a: { reportNum: string; company: string; role: string; root: string }) => { root: string };
};

/** The apply-runner packet for this row (one-tap submit), where run.mjs writes it. */
async function readPacket(report: string | null, company: string, role: string): Promise<ReviewPacket | null> {
  if (!report) return null;
  try {
    const { applicationArtifactPaths } = await coreModule<ArtifactsModule>("application-artifacts");
    const output = path.join(userRoot(), "output");
    const dir = path.join(applicationArtifactPaths({ reportNum: report, company, role, root: output }).root, "apply");
    return readReviewPacket(dir, output) as ReviewPacket | null;
  } catch {
    return null;
  }
}

function readOr(p: string | null, fallback = ""): string {
  try {
    return p ? fs.readFileSync(p, "utf8") : fallback;
  } catch {
    return fallback;
  }
}

export default async function ReviewPage() {
  const root = userRoot();
  // Prepared = the Notes-cell marker, never a novel Status value (the tracker
  // Status stays canonical; see the bulk-prepare contract).
  const prepared = readApplications().filter(
    (a) => /prepared:\s*awaiting review/i.test(a.notes) && !/prepared:\s*approved/i.test(a.notes),
  );
  const [claims, panels]: [Claim[], Map<number, PanelRun>] = prepared.length
    ? await Promise.all([uncertainClaims(), panelRunsByReport()])
    : [[], new Map()];
  const cvMd = readOr(path.join(root, "cv.md"));

  const items: ReviewItem[] = await Promise.all(prepared.map(async (a) => {
    const reportFile = findReportFile(a.n);
    // Report FILE number (kept zero-padded, it can differ from the app number)
    // names both the scratch HTML and the approve target. A backfilled row's
    // report file never exists, so fall back to the Report cell's own link —
    // the same number space the prepare stamp and set-status --report match.
    const linked = a.report.match(/\]\(([^)]+)\)/)?.[1];
    const report =
      (reportFile ? path.basename(reportFile).match(/^\d+/)?.[0] : undefined) ??
      (linked ? path.basename(linked).match(/^\d+/)?.[0] : undefined) ??
      null;
    const jdUnread = /Verification:(\*\*)?\s*unconfirmed/i.test(readOr(reportFile));
    // The tailored CV the prepare worker wrote (resolvePdfPaths convention):
    // ONLY the padded report number names it. A tracker-row-number fallback
    // can resolve a DIFFERENT application's CV when row and report numbers
    // diverge — better to show htmlMissing than review the wrong bullets.
    const htmlPath = report ? path.join(root, ".career-ops-web", "pdf-tmp", `cv-web-${report}.html`) : null;
    const html = htmlPath && fs.existsSync(htmlPath) ? htmlPath : undefined;
    const bullets = html
      ? reviewDelta(readOr(html), cvMd).map((b) => ({ ...b, claims: matchClaims(b.text, claims) }))
      : [];
    // Panel runs record the report number unpadded; the review key is padded.
    const panel = report ? (panels.get(parseInt(report, 10)) ?? null) : null;
    const packet = await readPacket(report, a.company, a.role);
    return {
      n: a.n,
      company: a.company,
      role: a.role,
      report,
      jdUnread,
      htmlMissing: !html,
      bullets,
      panel,
      packet,
      flagged: jdUnread || bullets.some((b) => b.claims.length > 0) || (panel?.questions ?? 0) > 0,
    };
  }));

  // Uncertainty first — flagged rows are the ones worth the human's attention.
  items.sort((x, y) => Number(y.flagged) - Number(x.flagged) || parseInt(y.n, 10) - parseInt(x.n, 10));

  return (
    <div className="mx-auto max-w-3xl px-4 py-6 max-sm:pb-24 sm:px-6 sm:py-8">
      <header className="mb-6">
        <h1 className="font-display text-2xl tracking-tight text-landing">Review</h1>
        <p className="mt-1 text-sm text-muted">
          Prepared applications awaiting your sign-off. A filled Greenhouse form can be approved and submitted from here; anything else you submit by hand.
        </p>
      </header>
      <ReviewQueue items={items} />
    </div>
  );
}
