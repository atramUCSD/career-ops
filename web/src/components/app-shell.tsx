"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { MotionConfig, motion } from "motion/react";
import { cn } from "@/lib/cn";
import { CoMark } from "@/components/co-mark";
import { AssistantConsole } from "@/components/assistant-console";
import { MobileNav } from "@/components/mobile-nav";
import { ThemeToggle } from "@/components/theme-toggle";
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
        Skip to content
      </a>
      <AmbientGlow />
      <MobileNav followupsEnabled={followupsEnabled} />
      {/* md: only. Under md the sticky MobileNav sits above this box, so a
          full-height min made every short page scroll by the header height. */}
      <div className="flex md:min-h-screen">
        <aside className="glass sticky top-0 hidden print:hidden h-screen w-60 shrink-0 flex-col overflow-y-auto border-0! border-r! p-4 md:flex">
          <Link href="/" className="mb-8 flex items-center gap-2.5 rounded-md px-1 focus-ring-inset">
            <CoMark size={32} />
            <span className={`${instrumentSerif.className} relative -top-px text-2xl font-normal tracking-tight text-landing`}>
              career-ops
            </span>
          </Link>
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
                  <span className="relative">{label}</span>
                  {chip && (
                    <span className="eyebrow relative ml-auto rounded-md border border-brand/30 bg-brand-soft px-1.5 py-0.5 text-2xs font-bold text-brand-text">
                      {chip}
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
        <main id="main-content" tabIndex={-1} className="flex-1 overflow-x-hidden pb-[calc(5rem+env(safe-area-inset-bottom))] focus:outline-none md:pb-16">{children}</main>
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
