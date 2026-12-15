import { CompaniesView } from "@/components/companies/companies-view";
import { PageFrame } from "@/components/page-frame";
import { Card } from "@/components/ui/card";
import { loadCompanyRows } from "@/lib/company-intel-store";

// Read at request time so a bare checkout renders; nothing here spends tokens.
export const dynamic = "force-dynamic";

export default function CompaniesPage() {
  const { rows, store, storeError } = loadCompanyRows();
  return (
    <PageFrame width="wide">
      <div className="mb-6">
        <h1 className="font-display text-2xl tracking-tight text-landing">Companies</h1>
        <p className="mt-1.5 max-w-xl text-sm text-muted">Competitive analysis of the companies in your search</p>
      </div>
      {storeError && (
        <Card tone="bad" inset role="alert" className="mb-4">
          <p className="text-sm text-foreground">Your saved company research could not be read, so nothing will be saved until it is fixed.</p>
          <p className="mt-1 break-all text-xs text-muted">{storeError}</p>
        </Card>
      )}
      <CompaniesView rows={rows} weights={store.weights} storeError={storeError} />
    </PageFrame>
  );
}
