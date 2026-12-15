import { LayoutDashboard, Compass, SquareKanban, ListChecks, ClipboardCheck, Send, Radar, BarChart3, FileText, Files, Settings, CalendarClock, Wand2, FolderOpen, Building2 } from "lucide-react";
import type { ComponentType, SVGProps } from "react";

// Single source of truth for the app's primary destinations — shared by the
// desktop sidebar and the mobile nav so they can never drift.
export type NavItem = {
  href: string;
  label: string;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  chip?: string;
  /** Fork-local: kept off the sidebar and mobile nav, still in the command palette and at its URL. */
  stashed?: boolean;
};

export const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Home", icon: LayoutDashboard },
  { href: "/explore", label: "Explore", icon: Compass, chip: "New", stashed: true },
  { href: "/scheduled-scans", label: "Scheduled scans", icon: CalendarClock, stashed: true },
  { href: "/board", label: "Board", icon: SquareKanban, stashed: true },
  { href: "/pipeline", label: "Pipeline", icon: ListChecks },
  { href: "/review", label: "Review", icon: ClipboardCheck },
  { href: "/followups", label: "Follow-ups", icon: Send },
  { href: "/portals", label: "Portals", icon: Radar },
  { href: "/companies", label: "Companies", icon: Building2 },
  { href: "/analytics", label: "Analytics", icon: BarChart3, stashed: true },
  { href: "/cv", label: "CV", icon: FileText },
  { href: "/workspace", label: "New application", icon: FileText, chip: "Easy", stashed: true },
  { href: "/documents", label: "Documents", icon: Files, stashed: true },
  { href: "/output", label: "Preparation", icon: FolderOpen },
  { href: "/setup", label: "Setup", icon: Wand2, stashed: true },
  { href: "/config", label: "Config", icon: Settings },
];

export function visibleNavItems(followupsEnabled: boolean, includeStashed = false): NavItem[] {
  return NAV_ITEMS.filter((item) => (followupsEnabled || item.href !== "/followups") && (includeStashed || !item.stashed));
}

export function isActivePath(href: string, pathname: string): boolean {
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}
