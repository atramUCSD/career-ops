import { pageFrameWidthClass } from "@/components/page-frame";
import { Skeleton } from "@/components/ui/skeleton";

export default function CompaniesLoading() {
  return (
    <div className={`mx-auto px-4 py-6 sm:px-6 sm:py-8 max-sm:pb-24 ${pageFrameWidthClass.wide}`} aria-label="Loading companies">
      <div className="mb-6">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="mt-2 h-4 w-full max-w-md" />
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-7 w-24 rounded-md" />
        ))}
        <Skeleton className="h-9 w-56 rounded-md sm:ml-auto" />
      </div>
      <Skeleton className="mb-4 h-12 w-full rounded-xl" />
      <div className="space-y-2 rounded-xl border border-border p-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-9 w-full" />
        ))}
      </div>
    </div>
  );
}
