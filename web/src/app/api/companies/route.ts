import { readJsonObject } from "@/lib/json-body";
import { companyKey, sanitizeUserEdits } from "@/lib/company-intel.mjs";
import { cleanWeights, companyIntelPath, updateCompanyIntel, type IntelFile } from "@/lib/company-intel-store";

// The user's own edits to the companies board: ratings, notes, the board star,
// hand-added names and the score weights. Research results are written only by
// /api/companies/research, after the server parses and sanitizes them.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ADD = 100;

type Body = { op?: unknown; key?: unknown; name?: unknown; patch?: unknown; names?: unknown; weights?: unknown };

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export async function POST(req: Request) {
  // Resolved before the write queue: a profile switch while this waits must not redirect it.
  const storeFile = companyIntelPath();
  const body = await readJsonObject<Body>(req);
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });

  let mutate: (file: IntelFile) => void;
  switch (body.op) {
    case "edit": {
      const key = text(body.key);
      const name = text(body.name);
      const patch = sanitizeUserEdits(body.patch);
      if (!key || !patch) return Response.json({ error: "edit needs a key and a valid patch" }, { status: 400 });
      mutate = (file) => {
        const entry = file.companies[key];
        // A null rating in the patch is kept as null, which reads as "cleared".
        const user = { ...entry?.user, ...patch };
        file.companies[key] = { ...entry, name: entry?.name || name || key, user };
      };
      break;
    }
    case "add": {
      if (!Array.isArray(body.names)) return Response.json({ error: "add needs a names list" }, { status: 400 });
      const names = body.names.map(text).filter(Boolean).slice(0, MAX_ADD);
      const added = names.map((name) => ({ name, key: companyKey(name) })).filter((n) => n.key);
      if (!added.length) return Response.json({ error: "no usable company names" }, { status: 400 });
      mutate = (file) => {
        for (const { name, key } of added) {
          const entry = file.companies[key];
          file.companies[key] = { ...entry, name: entry?.name || name, user: { ...entry?.user, board: true } };
        }
      };
      break;
    }
    case "weights": {
      if (!body.weights || typeof body.weights !== "object") return Response.json({ error: "weights must be an object" }, { status: 400 });
      const weights = cleanWeights(body.weights);
      mutate = (file) => {
        file.weights = weights;
      };
      break;
    }
    case "forget": {
      const key = text(body.key);
      if (!key) return Response.json({ error: "forget needs a key" }, { status: 400 });
      mutate = (file) => {
        if (file.companies[key]) delete file.companies[key].intel;
      };
      break;
    }
    default:
      return Response.json({ error: "op must be edit, add, weights or forget" }, { status: 400 });
  }

  try {
    const store = await updateCompanyIntel(mutate, storeFile);
    return Response.json({ ok: true, store });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
