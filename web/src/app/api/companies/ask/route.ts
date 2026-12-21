import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliSubstitutionNotice, cliUnavailableError, resolveCliOrFallback } from "@/lib/clis";
import { profilePreamble, spawnEnv } from "@/lib/career-ops";
import { CAPS } from "@/lib/worker-capabilities.mjs";
import { scopeFrom } from "@/lib/claude-invocation.mjs";
import { fencingReport } from "@/lib/cli-fencing.mjs";
import { parseClaudeEvent } from "@/lib/run-cli-support.mjs";
import { codexFencingSupported } from "@/lib/cli-fencing-probe.mjs";
import { spillOversizedPrompt } from "@/lib/oversized-prompt.mjs";
import { readJsonObject } from "@/lib/json-body";
import { compositeScore, effectiveRatings } from "@/lib/company-intel.mjs";
import { buildAskPrompt } from "@/lib/company-intel-prompt.mjs";
import { loadCompanyRows, readProfileSummary } from "@/lib/company-intel-store";
import { SECRET_READ_DENY } from "@/lib/apply/planner";

// Free-form questions about the companies on the board. Read-only with web
// search, writes nothing; the answer streams to the browser as text deltas.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 240;

// The dataset is stored web text, so a page that poisoned a research record speaks
// again here. The worker keeps Read only for a prompt spilled to a file, and no
// WebFetch: with nothing to open, no url can carry what it read out of the machine.
// Claude applies Read rules to Glob and Grep too; the bare names close them outright.
const ASK_SCOPE = scopeFrom("Read,WebSearch");
const ASK_DENY = `${ASK_SCOPE.disallowed},Glob,Grep,${SECRET_READ_DENY},Read(**/data/**),Read(~/.claude/**)`;
const CODEX_ISOLATION_FLAGS = ["--strict-config", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check"];
const CODEX_OUTPUT_FLAG = "--output-last-message";
const KILL_MS = 180_000;
const MAX_QUESTION = 2000;
const MAX_KEYS = 60;

export async function POST(req: Request) {
  const body = await readJsonObject<{ question?: unknown; keys?: unknown; cliId?: unknown }>(req);
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });
  const question = typeof body.question === "string" ? body.question.trim() : "";
  const requestedCliId = typeof body.cliId === "string" ? body.cliId : "";
  if (!question || !requestedCliId) return Response.json({ error: "question and cliId required" }, { status: 400 });
  if (question.length > MAX_QUESTION) return Response.json({ error: `Keep the question under ${MAX_QUESTION} characters.` }, { status: 400 });
  const keys = body.keys ?? [];
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string") || keys.length > MAX_KEYS) {
    return Response.json({ error: `keys must be a list of at most ${MAX_KEYS} company keys` }, { status: 400 });
  }

  const resolved = resolveCliOrFallback(requestedCliId);
  if (!resolved) return Response.json(cliUnavailableError(requestedCliId), { status: 404 });
  const { spec, binPath } = resolved;
  const cliId = spec.id;
  const substitution = cliSubstitutionNotice(resolved);

  const { rows, store } = loadCompanyRows();
  const wanted = new Set(keys);
  const selected = rows.filter((r) => (wanted.size ? wanted.has(r.key) : r.board));
  if (!selected.length) return Response.json({ error: "No companies to ask about. Star some or pick them first." }, { status: 400 });
  const companies = selected.map((r) => {
    const ratings = effectiveRatings(r.intel, r.user);
    // The AI's own rating reasons and the CLI name add tokens, not answers.
    const facts = Object.fromEntries(Object.entries(r.intel ?? {}).filter(([k]) => k !== "ai" && k !== "cli"));
    return {
      name: r.name,
      ...facts,
      ratings,
      score: compositeScore(ratings, store.weights),
      openRoles: r.openRoles,
      statuses: r.statuses,
    };
  });
  const prompt = `${profilePreamble()}${buildAskPrompt({ question, companies, profileSummary: readProfileSummary() })}`;

  const isClaude = cliId === "claude";
  const isCodex = cliId === "codex";

  if (isCodex && !(await codexFencingSupported(binPath, { alsoRequiresInExec: [...CODEX_ISOLATION_FLAGS, CODEX_OUTPUT_FLAG] }))) {
    return Response.json(
      { code: "CODEX_UNSUPPORTED", error: "Codex CLI does not support the required read-only execution flags. Update Codex and try again." },
      { status: 400 },
    );
  }

  // Every CLI gets an empty temporary cwd, never the data root: this worker reads
  // stranger-written text, and a cwd at the data root put cv.md, the profile and the
  // reports in reach of its Read tool.
  let childCwd: string;
  try {
    childCwd = fs.mkdtempSync(path.join(os.tmpdir(), isCodex ? "career-ops-codex-" : "career-ops-worker-"));
  } catch {
    return Response.json(
      { code: isCodex ? "CODEX_TEMP_DIR_FAILED" : "TEMP_DIR_FAILED", error: "Ask could not create an isolated workspace." },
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
        ASK_SCOPE.allowed,
        "--disallowedTools",
        ASK_DENY,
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

      let buf = "";
      let sentText = false;
      let breakBeforeText = false;
      let cliError = "";
      let timedOut = false;
      let costUsd: number | undefined;
      const sendText = (t: string) => {
        if (!t) return;
        // Text blocks on either side of a tool call arrive back to back.
        const lead = breakBeforeText && sentText ? "\n\n" : "";
        breakBeforeText = false;
        sentText = true;
        send({ type: "text", text: lead + t });
      };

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
          sendText(d);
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
            breakBeforeText = true;
            send({ type: "tool", name: ev.tool });
          }
          if (ev.text) sendText(ev.text);
          if (typeof ev.costUsd === "number") costUsd = ev.costUsd;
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

      let settled = false;
      const settle = (code: number | null, launchError?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(killer);
        spill?.cleanup?.();
        if (isCodex && !launchError) {
          try {
            sendText(fs.readFileSync(codexResultFile!, "utf8").trim());
          } catch {
            /* no final message: reported below */
          }
        }
        cleanupChildCwd();
        if (launchError) send({ type: "error", msg: `${spec.name} failed: ${launchError}` });
        else if (timedOut) send({ type: "error", msg: `Stopped after ${KILL_MS / 60_000} minutes` });
        else if (cliError && !sentText) send({ type: "error", msg: `${spec.name}: ${cliError}` });
        else if (!sentText) send({ type: "error", msg: code ? `${spec.name} exited with code ${code}` : "No answer came back. Is the CLI signed in?" });
        else send({ type: "done", ...(costUsd !== undefined && { costUsd }) });
        finish();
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
