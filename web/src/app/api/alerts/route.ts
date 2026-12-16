import { execFile } from "node:child_process";
import path from "node:path";
import { resolveCodeRoot } from "@/lib/core/code-root.mjs";
import { careerOpsRoot, coreModule, rootScript, spawnEnv, userRoot, type NotifyModule } from "@/lib/career-ops";
import { alertsPatch } from "@/lib/alerts-config.mjs";
import { atomicWriteWithBackup } from "@/lib/core/safe-write";
import { withFileLock } from "@/lib/core/file-lock";
import { configErrorResponse, loadYamlDoc, setIn, toYaml } from "@/lib/yaml-doc.mjs";
import { readJsonObject } from "@/lib/json-body";
import { cachedByStamp, digestStamp } from "@/lib/digest-cache.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The active profile's email digest: what the next one would say (GET), its
// settings in config/alerts.yml (POST {config}), and the two runs a person
// asks for by hand (POST {action}). Composing and settings go through
// notify-email.mjs itself, so the preview is the mail the scheduler sends.

export async function GET() {
  const root = userRoot();
  try {
    const notify = await coreModule<NotifyModule>("notify-email");
    // Composing takes seconds and Home asks on every load; the inputs change only
    // when a file under data/ or config/ does. The day is in the stamp because
    // the digest's dates, week and age windows move with it.
    // Both days: the mail is dated locally, but buildModel ages rows by the UTC day.
    const now = new Date();
    const days = `${now.toLocaleDateString("en-CA")}/${now.toISOString().slice(0, 10)}`;
    const body = cachedByStamp(`alerts:${root}`, `${days}\n${digestStamp(root)}`, () => {
      const run = notify.composeRun({ root });
      const { lastRun } = notify.loadState(root);
      return { subject: run.subject, html: run.html, to: run.to, quiet: run.quiet, counts: run.counts, lastRun };
    });
    return Response.json(body);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

// test: send now, state untouched. seed: mark everything current as seen, send nothing.
const FLAGS: Record<string, string> = { test: "--test", seed: "--seed" };

const lastLine = (s: string) => s.trim().split(/\r?\n/).pop()?.trim() ?? "";

async function runAction(action: unknown): Promise<Response> {
  const flag = typeof action === "string" ? FLAGS[action] : undefined;
  if (!flag) return Response.json({ error: "action must be test or seed" }, { status: 400 });
  const env = await spawnEnv();
  // The send runs as its own process from the code root, where dotenv finds the
  // Gmail token; the server never holds it.
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [rootScript("notify-email"), flag, "--root", userRoot()],
      { cwd: resolveCodeRoot(process.cwd(), process.env), env, timeout: 60_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve(Response.json({ ok: true, message: lastLine(stdout) }));
        const message = error.killed ? "Timed out after 60 seconds." : lastLine(stderr) || lastLine(stdout) || error.message;
        resolve(Response.json({ error: message }, { status: 500 }));
      },
    );
  });
}

export async function POST(req: Request) {
  const body = await readJsonObject<Record<string, unknown>>(req);
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });
  if (body.action !== undefined) return runAction(body.action);

  const result = alertsPatch(body.config);
  if ("error" in result) return Response.json({ error: result.error }, { status: 400 });
  const file = path.join(userRoot(), "config", "alerts.yml");
  try {
    return await withFileLock(file, () => {
      const template = path.join(careerOpsRoot(), "config", "alerts.example.yml");
      const { doc, src, seeded } = loadYamlDoc(file, template, "config/alerts.yml");
      // notify-email reads `alerts:` when present and the top level otherwise.
      setIn(doc, doc.has("alerts") ? ["alerts"] : [], result.patch);
      atomicWriteWithBackup(file, toYaml(doc, src));
      return Response.json({ ok: true, seeded });
    });
  } catch (error) {
    return configErrorResponse(error);
  }
}
