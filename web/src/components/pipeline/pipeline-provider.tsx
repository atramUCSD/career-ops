"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { Application, InboxJob } from "@/lib/career-ops";

// A thin client mirror of the pipeline so BOTH the pages and the assistant
// console (a different subtree) can read inbox/applications. Hydrated once from
// /api/pipeline; refetches on demand (refetch()) after a status writeback or a
// new scan. No focus refetch: each one re-read the whole inbox.
type Snapshot = {
  inbox: InboxJob[];
  applications: Application[];
  loading: boolean;
  refetch: () => void;
};

const PipelineContext = createContext<Snapshot | null>(null);

export function usePipeline(): Snapshot {
  const c = useContext(PipelineContext);
  if (!c) throw new Error("usePipeline must be used within <PipelineProvider>");
  return c;
}

export function PipelineProvider({ children }: { children: React.ReactNode }) {
  const [inbox, setInbox] = useState<InboxJob[]>([]);
  const [applications, setApplications] = useState<Application[]>([]);
  const [loading, setLoading] = useState(true);

  const refetch = useCallback(() => {
    setLoading(true);
    fetch("/api/pipeline")
      .then((r) => r.json())
      .then((d) => {
        setInbox(Array.isArray(d.inbox) ? d.inbox : []);
        setApplications(Array.isArray(d.applications) ? d.applications : []);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    refetch();
  }, [refetch]);

  return (
    <PipelineContext.Provider value={{ inbox, applications, loading, refetch }}>
      {children}
    </PipelineContext.Provider>
  );
}
