"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Send } from "lucide-react";
import { useApply } from "@/components/apply/apply-provider";
import { Button } from "@/components/ui/button";
import { applyDestination, applyOpenArgs } from "@/lib/apply-destination.mjs";
import { useT } from "@/components/i18n-provider";

export function useStartApply() {
  const router = useRouter();
  const apply = useApply();
  return (dest: ReturnType<typeof applyDestination>, company: string) => {
    // usePathname() drops the query and hash. The list filter and the row anchor live there.
    const { pathname, search, hash } = window.location;
    const args = applyOpenArgs({ dest, company, from: `${pathname}${search}${hash}` });
    if (!args) return;
    apply.open(args.url, args.opts);
    router.push(args.href);
  };
}

export function ApplyButton({
  n,
  url,
  company,
  pdfReady,
  quiet = false,
  alreadyOnReport = true,
}: {
  n: string;
  url?: string;
  company: string;
  pdfReady: boolean;
  quiet?: boolean;
  alreadyOnReport?: boolean;
}) {
  const start = useStartApply();
  const t = useT();
  const dest = applyDestination({ n, pdfOnDisk: pdfReady, postingUrl: url, alreadyOnReport });

  if (dest.kind !== "apply") {
    return (
      <span className="inline-flex max-w-sm flex-col items-start gap-0.5">
        <span className="text-xs text-muted">{dest.message}</span>
        {dest.nextHref && dest.nextLabel && (
          <Link href={dest.nextHref} className="text-xs font-medium text-brand-text hover:underline">
            {dest.nextLabel}
          </Link>
        )}
      </span>
    );
  }
  return (
    <Button
      type="button"
      variant={quiet ? "secondary" : "primary"}
      size="sm"
      onClick={() => start(dest, company)}
      title={
        quiet
          ? t("Below the apply line or flagged caution. Opens the form pre-filled. You review and submit it yourself.")
          : t("Opens the form pre-filled. You review and submit it yourself.")
      }
    >
      <Send aria-hidden className="size-3.5" /> {t("Apply")}
    </Button>
  );
}
