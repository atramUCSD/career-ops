import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { noMarkdownImages } from "@/lib/markdown-options.mjs";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  colIndex,
  fitColumnIndex,
  fitTone,
  isStarTableHeader,
  parsePipeTable,
  splitPipeTables,
} from "@/lib/report-tables.mjs";
import { getT } from "@/lib/i18n/server";
import type { T } from "@/lib/i18n";

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (typeof node === "object" && "props" in node) {
    return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

// Tables span the column and scroll inside an Inset container instead of overflowing at phone width.
function Table({ node: _node, ...props }: React.TableHTMLAttributes<HTMLTableElement> & { node?: unknown }) {
  return (
    <div className="my-4 overflow-x-auto rounded-xl border border-border">
      <table {...props} className="w-full" />
    </div>
  );
}

function markdownComponents(fitCol: number) {
  let tdIndex = 0;
  return {
    table: Table,
    tr: ({ children, ...props }: React.HTMLAttributes<HTMLTableRowElement>) => {
      tdIndex = 0;
      return <tr {...props}>{children}</tr>;
    },
    td: ({ children, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) => {
      const i = tdIndex++;
      const tone = i === fitCol ? fitTone(nodeText(children)) : null;
      if (!tone) return <td {...props}>{children}</td>;
      return (
        <td {...props}>
          <Badge tone={tone}>{children}</Badge>
        </td>
      );
    },
  };
}

function StarCards({ header, rows, t }: { header: string[]; rows: string[][]; t: T }) {
  const iNum = colIndex(header, ["#"]);
  const iReq = colIndex(header, ["jd requirement", "requirement"]);
  const iStory = colIndex(header, ["story"]);
  const iS = colIndex(header, ["s"]);
  const iT = colIndex(header, ["t"]);
  const iA = colIndex(header, ["a"]);
  const iR = colIndex(header, ["r"]);
  const iRef = colIndex(header, ["reflection"]);

  const fields = [
    { key: "Situation", label: t.ctx("star", "Situation"), i: iS },
    { key: "Task", label: t.ctx("star", "Task"), i: iT },
    { key: "Action", label: t.ctx("star", "Action"), i: iA },
    { key: "Result", label: t.ctx("star", "Result"), i: iR },
    { key: "Reflection", label: t.ctx("star", "Reflection"), i: iRef },
  ].filter((f) => f.i >= 0);

  return (
    <ol className="my-4 list-none space-y-2 p-0">
      {rows.map((row, i) => {
        const num = iNum >= 0 ? row[iNum] : String(i + 1);
        const req = iReq >= 0 ? row[iReq] : "";
        const story = iStory >= 0 ? row[iStory] : "";
        return (
          <li key={i}>
            <details className="group overflow-hidden rounded-xl border border-border bg-surface/40">
              <summary className="flex min-h-11 cursor-pointer list-none items-start gap-3 px-4 py-3 focus-ring-inset transition-colors duration-150 ease-out hover:bg-surface-hover">
                <span className="mt-0.5 shrink-0 font-mono text-xs tabular-nums text-faint">{num}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{req || story || t("Story {n}", { n: num })}</span>
                  {req && story ? <span className="mt-0.5 block text-xs text-muted">{story}</span> : null}
                </span>
                <ChevronDown aria-hidden className="mt-0.5 size-4 shrink-0 text-faint group-open:rotate-180 motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out print:hidden" />
              </summary>
              <dl className="grid gap-3 border-t border-border px-4 py-3 sm:grid-cols-2">
                {fields.map((f) => {
                  const value = row[f.i] ?? "";
                  if (!value) return null;
                  return (
                    <div key={f.key} className={f.key === "Reflection" ? "sm:col-span-2" : undefined}>
                      <dt className="font-mono text-2xs eyebrow text-faint">{f.label}</dt>
                      <dd className="mt-1 text-sm text-foreground">{value}</dd>
                    </div>
                  );
                })}
              </dl>
            </details>
          </li>
        );
      })}
    </ol>
  );
}

/** Opens a link in a new tab, for a report shown beside work that must not be navigated away from. */
function NewTabLink({ node: _node, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  return <a {...props} target="_blank" rel="noopener noreferrer" />;
}

/** GFM report body: STAR+R grids become cards; Fit cells become tone badges. */
export async function ReportMarkdown({ children, linksInNewTab = false }: { children: string; linksInNewTab?: boolean }) {
  const t = await getT();
  const links = linksInNewTab ? { a: NewTabLink } : {};
  const chunks = splitPipeTables(children);
  return (
    <>
      {chunks.map((c, i) => {
        if (c.type === "table") {
          const parsed = parsePipeTable(c.text);
          if (parsed && isStarTableHeader(parsed.header)) {
            return <StarCards key={i} header={parsed.header} rows={parsed.rows} t={t} />;
          }
          const fitCol = parsed ? fitColumnIndex(parsed.header) : -1;
          return (
            <ReactMarkdown key={i} remarkPlugins={[remarkGfm]} components={{ ...markdownComponents(fitCol), ...links }} {...noMarkdownImages}>
              {c.text}
            </ReactMarkdown>
          );
        }
        return (
          <ReactMarkdown key={i} remarkPlugins={[remarkGfm]} components={{ ...links, table: Table }} {...noMarkdownImages}>
            {c.text}
          </ReactMarkdown>
        );
      })}
    </>
  );
}
