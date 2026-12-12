import { NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { userRoot } from "@/lib/career-ops";
import { atomicWrite, atomicWriteWithBackup, resolveUserFileWriteTarget } from "@/lib/core/safe-write";
import { withFileLock, FileBusyError } from "@/lib/core/file-lock";

import { decideCvWrite } from "@/lib/cv-write.mjs";
import { readJsonObject } from "@/lib/json-body";

function cvPath() {
  return path.join(userRoot(), "cv.md");
}

export async function GET() {
  try {
    return NextResponse.json({ content: fs.readFileSync(cvPath(), "utf8"), exists: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NextResponse.json({ content: "", exists: false });
    return NextResponse.json({ error: "Couldn't read cv.md." }, { status: 500 });
  }
}

function readCv(file: string): { exists: boolean; content: string } {
  try {
    return { exists: true, content: fs.readFileSync(file, "utf8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, content: "" };
    throw err;
  }
}

// The new CV (up to 200KB, cv-write.mjs) travels with the copy this editor
// last saw, both JSON-escaped: more than the 1 MiB default.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export async function POST(req: Request) {
  const body = await readJsonObject<{ content?: string; backup?: boolean; expected?: { content?: string; exists?: boolean } }>(req, { maxBytes: MAX_BODY_BYTES });
  if (!body) return NextResponse.json({ error: "bad json" }, { status: 400 });
  try {
    // Read, compare and write under one lock, or two tabs saving at once both
    // pass the expected-content check and the second silently wins.
    const result = await withFileLock(cvPath(), () => {
      const target = resolveUserFileWriteTarget(cvPath());
      const decision = decideCvWrite(readCv(target), body);
      if (!decision.ok) return decision;
      if (decision.backup) return { ok: true as const, bak: atomicWriteWithBackup(target, body.content as string) };
      atomicWrite(target, body.content as string);
      return { ok: true as const, bak: null };
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    const bak = result.bak;
    return NextResponse.json({ ok: true, backedUp: !!bak });
  } catch (error) {
    if (error instanceof FileBusyError) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: "write failed" }, { status: 500 });
  }
}
