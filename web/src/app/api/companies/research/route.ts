import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliSubstitutionNotice, cliUnavailableError, resolveCliOrFallback } from "@/lib/clis";
import { profilePreamble, spawnEnv, userRoot } from "@/lib/career-ops";
import { CAPS } from "@/lib/worker-capabilities.mjs";
import { scopeFrom } from "@/lib/claude-invocation.mjs";
import { fencingReport } from "@/lib/cli-fencing.mjs";
import { parseClaudeEvent } from "@/lib/run-cli-support.mjs";
import { codexFencingSupported } from "@/lib/cli-fencing-probe.mjs";
import { spillOversizedPrompt } from "@/lib/oversized-prompt.mjs";
import { readJsonObject } from "@/lib/json-body";
import { sanitizeIntel } from "@/lib/company-intel.mjs";
import { buildResearchPrompt, parseIntelEnvelope } from "@/lib/company-intel-prompt.mjs";
import { companyIntelPath, loadCompanyRows, readProfileSummary, updateCompanyIntel } from "@/lib/company-intel-store";
import { SECRET_READ_DENY } from "@/lib/apply/planner";

// One company's shallow web research. The worker is read-only with web search;
// it returns one JSON envelope, and only this route parses, sanitizes and saves
// it. The agent's text never reaches the browser: it carries the envelope, and
// the page shows the saved record instead.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 240;

const RESEARCH_SCOPE = scopeFrom("WebFetch,WebSearch");
// The worker reads pages a stranger wrote, from an empty temporary cwd. It needs
// nothing local, because it can also fetch any URL: a page that talks it into reading
// a file has an exit. The one Read it keeps is the spilled-prompt file, which
// spillOversizedPrompt writes under the cwd when the prompt is too long for argv.
// Claude applies Read rules to Glob and Grep too; the bare names close them outright.
const RESEARCH_DENY = `${RESEARCH_SCOPE.disallowed},Glob,Grep,${SECRET_READ_DENY},Read(**/data/**),Read(~/.claude/**)`;
const CODEX_ISOLATION_FLAGS = ["--strict-config", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check"];
const CODEX_OUTPUT_FLAG = "--output-last-message";
const KILL_MS = 180_000;
const NOTHING_USABLE = "The research returned nothing usable";

export async function POST(req: Request) {
  const body = await readJsonObject<{ key?: unknown; cliId?: unknown }>(req);
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const requestedCliId = typeof body.cliId === "string" ? body.cliId : "";
  if (!key || !requestedCliId) return Response.json({ error: "key and cliId required" }, { status: 400 });

  const resolved = resolveCliOrFallback(requestedCliId);
  if (!resolved) return Response.json(cliUnavailableError(requestedCliId), { status: 404 });
  const { spec, binPath } = resolved;
  const cliId = spec.id;
  const substitution = cliSubstitutionNotice(resolved);

  // The profile is resolved now, not when the run ends up to 3 minutes later:
  // a switch meanwhile must not land this profile's research in another's store.
  const storeFile = companyIntelPath();
  // Refuse before spending tokens on a result that could not be saved.
  const { rows, storeError } = loadCompanyRows();
  if (storeError) return Response.json({ error: storeError }, { status: 500 });
  const row = rows.find((r) => r.key === key);
  // No fallback to the client's name: a key missing here was queued under another
  // profile (or its last posting left the inbox), and researching it would write
  // that company into this profile's store.
  if (!row) return Response.json({ error: "This company is not in the active profile's data any more. Reload the page." }, { status: 409 });
  const company = row.name;

  const isClaude = cliId === "claude";
  const isCodex = cliId === "codex";

  if (isCodex && !(await codexFencingSupported(binPath, { alsoRequiresInExec: [...CODEX_ISOLATION_FLAGS, CODEX_OUTPUT_FLAG] }))) {
    return Response.json(
      { code: "CODEX_UNSUPPORTED", error: "Codex CLI does not support the required read-only execution flags. Update Codex and try again." },
      { status: 400 },
    );
  }

  const context = {
    openRoles: row.openRoles,
    roles: row.jobs.map((j) => j.role).filter(Boolean),
    locations: row.locations,
  };
  const prompt = `${profilePreamble()}${buildResearchPrompt({ company, context, profileSummary: readProfileSummary() })}`;

  // Every CLI gets an empty temporary cwd, never the data root: this worker reads
  // stranger-written text, and a cwd at the data root put cv.md, the profile and the
  // reports in reach of its Read tool.
  let childCwd: string;
  try {
    childCwd = fs.mkdtempSync(path.join(os.tmpdir(), isCodex ? "career-ops-codex-" : "career-ops-worker-"));
  } catch {
    return Response.json(
      { code: isCodex ? "CODEX_TEMP_DIR_FAILED" : "TEMP_DIR_FAILED", error: "Research could not create an isolated workspace." },
      { status: 400 },
    );
  }
  const codexResultFile = isCodex ? path.join(childCwd, "final-response.txt") : undefined;

  const buildArgs = (p: string) => isClaude
    ? [
        "-p",
        p,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        "acceptEdits",
        // Zero MCP servers, so the tool lists below are everything this worker can reach (#2507).
        "--strict-mcp-config",
        "--allowedTools",
        `${RESEARCH_SCOPE.allowed},Read(./.evaluation-instructions-*/**)`,
        "--disallowedTools",
        RESEARCH_DENY,
      ]
    : isCodex
      ? ["exec", ...CODEX_ISOLATION_FLAGS, CODEX_OUTPUT_FLAG, codexResultFile!, p]
      : spec.args(p);

  const cleanupChildCwd = () => {
    try {
      fs.rmSync(childCwd, { recursive: true, force: true });
    } catch {
      /* best-effort temporary-directory cleanup */
    }
  };

  let child;
  let spill: ReturnType<typeof spillOversizedPrompt> | undefined;
  try {
    spill = spillOversizedPrompt({
      prompt,
      buildArgs,
      binPath,
      fencing: { cliId, capabilities: CAPS.webSearchOnly },
      root: childCwd,
    });
    child = spawnHeadlessCli(
      binPath,
      spill.args,
      { cwd: childCwd, env: await spawnEnv(), windowsHide: true },
      { cliId, capabilities: CAPS.webSearchOnly },
    );
  } catch (e) {
    spill?.cleanup?.();
    cleanupChildCwd();
    return Response.json({ error: e instanceof Error ? e.message : "failed to start the CLI" }, { status: 500 });
  }

  const encoder = new TextEncoder();
  let closed = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (obj: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        } catch {
          closed = true;
        }
      };
      const finish = () => {
        clearTimeout(killer);
        clearInterval(heartbeat);
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      let text = "";
      let buf = "";
      let cliError = "";
      let timedOut = false;
      let costUsd: number | undefined;
      let tokens: number | undefined;

      heartbeat = setInterval(() => send({ type: "keepalive" }), 10_000);
      killer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, KILL_MS);

      const fencing = fencingReport({ cliId, cliName: spec.name, capabilities: CAPS.webSearchOnly });
      if (fencing.notice) send({ type: "status", label: fencing.notice });
      if (substitution) send({ type: "status", label: substitution });

      const isFatal = spec.stderrIsFatal ?? ((line: string) => /error|not found|denied|fatal/i.test(line));
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        // Codex's answer is read from codexResultFile at close; its console echoes the prompt.
        if (isCodex) return;
        if (!isClaude) {
          text += d;
          return;
        }
        buf += d;
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = parseClaudeEvent(line);
          if (!ev) continue;
          if (ev.tool) {
            // Text blocks around a tool call arrive back to back; the envelope
            // markers count only alone on their line, so keep the blocks apart.
            text += "\n";
            send({ type: "tool", name: ev.tool });
          }
          if (ev.text) text += ev.text;
          if (typeof ev.costUsd === "number") costUsd = ev.costUsd;
          if (ev.tokens) tokens = ev.tokens;
          if (ev.error) cliError = ev.error;
        }
      });
      child.stderr.on("data", (d: string) => {
        // Codex's stderr carries the whole prompt; never surface it.
        if (isCodex) return;
        for (const line of d.split(/\r?\n/)) {
          if (line.trim() && isFatal(line)) cliError = line.trim().slice(0, 300);
        }
      });

      // Persisting is not tied to the response: a client that goes away after
      // the envelope arrived still gets its tokens' worth saved.
      const persist = async (code: number | null) => {
        if (isCodex) {
          try {
            text = fs.readFileSync(codexResultFile!, "utf8");
          } catch {
            /* no final message: reported below */
          }
        }
        cleanupChildCwd();
        const parsed = parseIntelEnvelope(text);
        // A salvaged envelope (cut off by the kill timer or a closed tab, or malformed
        // JSON) keeps only its first fields. The last ones are news, sources and the
        // AI ratings, so saving it would replace a complete record with a stub.
        const cut = parsed.ok && parsed.truncated;
        const record = parsed.ok && !cut ? sanitizeIntel(parsed.value, { now: new Date().toISOString(), cli: cliId }) : null;
        if (!record) {
          const msg = timedOut
            ? `Research stopped after ${KILL_MS / 60_000} minutes before it finished; nothing was saved`
            : cut
              ? "The research result was cut off or malformed; nothing was saved"
              : !parsed.ok && cliError
                ? `${spec.name}: ${cliError}`
                : !parsed.ok && code
                  ? `${spec.name} exited with code ${code}`
                  : NOTHING_USABLE;
          send({ type: "error", msg });
          return;
        }
        try {
          await updateCompanyIntel((file) => {
            const entry = file.companies[key];
            file.companies[key] = { ...entry, name: entry?.name || company, intel: record };
          }, storeFile);
        } catch (e) {
          send({ type: "error", msg: `Could not save the research: ${e instanceof Error ? e.message : String(e)}` });
          return;
        }
        send({ type: "saved", key, record });
        send({ type: "done", ...(costUsd !== undefined && { costUsd }), ...(tokens !== undefined && { tokens }) });
      };

      let settled = false;
      const settle = (code: number | null, launchError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);
        spill?.cleanup?.();
        if (launchError) {
          cleanupChildCwd();
          send({ type: "error", msg: `${spec.name} failed: ${launchError}` });
          finish();
          return;
        }
        persist(code).finally(finish);
      };
      child.on("error", (e) => settle(null, e.message));
      child.on("close", (code) => settle(code));
    },
    cancel() {
      closed = true;
      clearTimeout(killer);
      clearInterval(heartbeat);
      child.kill();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
