"use client";

import { useEffect, useState } from "react";
import { PanelLeftClose, PanelLeftOpen, MoveHorizontal } from "lucide-react";
import { cycleWidth } from "@/lib/appearance"; // same store as the Config page; ignored until saved settings have loaded
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MotionConfig, motion } from "motion/react";
import { cn } from "@/lib/cn";
import { CoMark } from "@/components/co-mark";
import { AssistantConsole } from "@/components/assistant-console";
import { MobileNav, translateNavChip, translateNavLabel } from "@/components/mobile-nav";
import { ThemeToggle } from "@/components/theme-toggle";
import { useT } from "@/components/i18n-provider";
import { BackToTop } from "@/components/back-to-top";
import { AmbientGlow } from "@/components/hero-glow";
import { CommandPalette } from "@/components/command-palette";
import { JobsProvider } from "@/components/jobs/job-store";
import { PipelineProvider } from "@/components/pipeline/pipeline-provider";
import { ApplyProvider } from "@/components/apply/apply-provider";
import { ExploreProvider } from "@/components/explore/explore-provider";
import { FirstScoreView } from "@/components/explore/first-score-view";
import { BetaBanner } from "@/components/beta/beta-banner";
import { WorkerPills } from "@/components/jobs/worker-pills";
import { UsageMeter } from "@/components/usage-meter";
import { ProfilePicker } from "@/components/profile-picker";
import { layoutMove } from "@/components/ui/motion";
import { instrumentSerif } from "@/lib/fonts";
import { visibleNavItems, isActivePath } from "@/lib/nav-items";

export function AppShell({ children, followupsEnabled }: { children: React.ReactNode; followupsEnabled: boolean }) {
  const pathname = usePathname();
  // #6905: hidden-sidebar preference. Hooks sit above the full-bleed return so
  // their order never depends on the route.
  const t = useT();
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      setCollapsed(localStorage.getItem("career-ops:sidebar") === "hidden");
    } catch {
      /* ignore */
    }
  }, []);
  const toggleSidebar = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem("career-ops:sidebar", next ? "hidden" : "shown");
    } catch {
      /* ignore */
    }
  };
  // Full-bleed: the camera lab and the setup wizard own the whole viewport, and
  // the shell's glass nav would put a fourth glass surface over them.
  if (pathname.startsWith("/lab") || pathname.startsWith("/setup")) return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
  return (
    // One switch for every motion visual: transforms go instant under reduced motion.
    <MotionConfig reducedMotion="user">
    <JobsProvider>
      <PipelineProvider>
      <ApplyProvider>
      <ExploreProvider>
      <a
        href="#main-content"
        className="sr-only rounded-md bg-brand text-sm font-medium text-brand-foreground focus:not-sr-only focus:fixed focus:px-3 focus:py-2 focus:left-3 focus:top-3 focus:z-[100] focus-ring"
      >
        {t("Skip to content")}
      </a>
      <AmbientGlow />
      <MobileNav followupsEnabled={followupsEnabled} />
      {/* md: only. Under md the sticky MobileNav sits above this box, so a
          full-height min made every short page scroll by the header height. */}
      <div className="flex md:min-h-screen">
        <aside className={cn("glass sticky top-0 hidden print:hidden h-screen w-60 shrink-0 flex-col overflow-y-auto border-0! border-r! p-4", !collapsed && "md:flex")}>
          <Link href="/" className="mb-8 flex items-center gap-2.5 rounded-md px-1 focus-ring-inset">
            <CoMark size={32} />
            <span className={`${instrumentSerif.className} relative -top-px text-2xl font-normal tracking-tight text-landing`}>
              career-ops
            </span>
          </Link>
          <div className="mb-4 flex items-center gap-1 px-1">
            <button type="button" onClick={toggleSidebar} aria-label={t("Hide sidebar")} title={t("Hide sidebar")} className="rounded-md p-2 text-muted focus-ring transition-colors duration-150 ease-out hover:bg-surface-hover hover:text-foreground">
              <PanelLeftClose className="size-4" aria-hidden />
            </button>
            <button type="button" onClick={cycleWidth} aria-label={t("Change page width")} title={t("Page width: small / medium / full")} className="rounded-md p-2 text-muted focus-ring transition-colors duration-150 ease-out hover:bg-surface-hover hover:text-foreground">
              <MoveHorizontal className="size-4" aria-hidden />
            </button>
          </div>
          <CommandPalette followupsEnabled={followupsEnabled} />
          <nav className="flex flex-col gap-1">
            {visibleNavItems(followupsEnabled).map(({ href, label, icon: Icon, chip }) => {
              const active = isActivePath(href, pathname);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "relative flex items-center gap-3 rounded-md px-3 py-2 text-sm focus-ring-inset transition-colors duration-150 ease-out",
                    active ? "text-brand-text" : "text-muted hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {/* One indicator shared by every item, so it slides to the new route instead of blinking. */}
                  {active && (
                    <motion.span
                      layoutId="nav-active"
                      aria-hidden
                      className="absolute inset-0 rounded-md bg-brand-soft"
                      transition={layoutMove}
                    />
                  )}
                  <Icon className="relative size-4" />
                  <span className="relative">{translateNavLabel(t, label)}</span>
                  {chip && (
                    <span className="eyebrow relative ml-auto rounded-md border border-brand/30 bg-brand-soft px-1.5 py-0.5 text-2xs font-bold text-brand-text">
                      {translateNavChip(t, chip)}
                    </span>
                  )}
                </Link>
              );
            })}
          </nav>

          <WorkerPills />

          <div className="mt-auto space-y-3 pt-4">
            <ProfilePicker />
            <UsageMeter />
            <ThemeToggle className="w-full" />
            <BetaBanner rail />
          </div>
        </aside>
        {collapsed && (
          <button type="button" onClick={toggleSidebar} aria-label={t("Show sidebar")} title={t("Show sidebar")}
            className="glass fixed left-3 top-3 z-30 hidden rounded-md p-2 text-muted focus-ring transition-colors duration-150 ease-out hover:text-foreground md:block print:hidden">
            <PanelLeftOpen className="size-4" aria-hidden />
          </button>
        )}
        {/* With no sidebar beside it (below md, or hidden), the version pill and Ask float
            over the main column: leave room under the page so its last rows scroll clear
            of them (#9377). Phones already get it from PageFrame's max-sm:pb-24. */}
        <main id="main-content" tabIndex={-1} className={cn("flex-1 overflow-x-hidden focus:outline-none", collapsed ? "sm:pb-12 md-tall:pb-32" : "sm:max-md:pb-12")}>{children}</main>
        <div className="print:hidden">
          <AssistantConsole />
          <BackToTop />
          <FirstScoreView />
          <BetaBanner />
        </div>
      </div>
      </ExploreProvider>
      </ApplyProvider>
      </PipelineProvider>
    </JobsProvider>
    </MotionConfig>
  );
}
