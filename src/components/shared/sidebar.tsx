"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { NavItem } from "@/components/ui/nav-item";
import {
  LayoutDashboard,
  Calendar,
  CreditCard,
  Wallet,
  SlidersHorizontal,
  ShieldCheck,
  IndianRupee,
  Sparkles,
  Inbox,
  Menu,
  Settings,
  BookOpen,
  ChevronRight,
  X,
} from "lucide-react";
import { useImportsBadge } from "@/lib/use-imports-badge";
import type { SyncBadge } from "@/lib/sync-badge";
import { GuidePanel } from "./guide-sheet";
import { cn } from "@/lib/utils";
import type { LucideIcon } from "lucide-react";

type NavEntry = {
  href: string;
  label: string;
  mobileLabel?: string;
  icon: LucideIcon;
  badge?: boolean;
  // Mobile: in the bottom bar, or in the "More" sheet.
  mobile: "bar" | "more";
  iconClass: string;
};

// Each destination gets its own icon-circle color — Coin by Zerodha gives
// every sidebar item a distinct hue rather than tinting all of them with
// one accent, a playful touch against an otherwise monochrome+blue system.
const navItems: NavEntry[] = [
  { href: "/dashboard",   label: "Dashboard",  mobile: "bar", icon: LayoutDashboard,    iconClass: "bg-blue-100 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400" },
  { href: "/months",      label: "Year View",  mobileLabel: "Year", mobile: "bar", icon: Calendar, iconClass: "bg-orange-100 text-orange-600 dark:bg-orange-500/15 dark:text-orange-400" },
  { href: "/cards",       label: "Cards",      mobile: "bar", icon: CreditCard,        iconClass: "bg-purple-100 text-purple-600 dark:bg-purple-500/15 dark:text-purple-400" },
  { href: "/imports",     label: "Sync",       mobile: "bar", icon: Inbox, badge: true, iconClass: "bg-teal-100 text-teal-600 dark:bg-teal-500/15 dark:text-teal-400" },
  { href: "/receivables", label: "Chits & Owed", mobile: "more", icon: Wallet,         iconClass: "bg-fuchsia-100 text-fuchsia-600 dark:bg-fuchsia-500/15 dark:text-fuchsia-400" },
  { href: "/templates",   label: "Recurring",  mobile: "more", icon: SlidersHorizontal, iconClass: "bg-amber-100 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400" },
];

// Rows of the mobile "More" sheet that only live there (desktop has them in
// the sidebar footer or the avatar menu).
const moreExtras: { href: string; label: string; icon: LucideIcon; iconClass: string }[] = [
  { href: "/settings", label: "Settings",     icon: Settings, iconClass: "bg-slate-100 text-slate-600 dark:bg-slate-500/15 dark:text-slate-300" },
  { href: "/pricing",  label: "Subscription", icon: Sparkles, iconClass: "bg-primary/10 text-primary" },
];

interface SidebarProps {
  isAdmin: boolean;
  importsBadge?: SyncBadge;
}

export function Sidebar({ isAdmin, importsBadge }: SidebarProps) {
  const pathname = usePathname();
  const sync = useImportsBadge(importsBadge);
  // A dead Gmail token outranks the pending count: it means nothing new
  // will arrive until reconnect.
  const syncBadge = sync.needsReauth ? "!" : sync.count;
  const syncTone = sync.needsReauth ? "alert" as const : "default" as const;
  const [moreOpen, setMoreOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const isActive = (href: string) => pathname === href || pathname.startsWith(href + "/");
  const moreItems = navItems.filter(i => i.mobile === "more");
  const moreActive = moreItems.some(i => isActive(i.href)) || moreExtras.some(i => isActive(i.href));
  // Close the sheet on navigation (adjust-state-on-prop-change).
  const [prevPath, setPrevPath] = useState(pathname);
  if (pathname !== prevPath) { setPrevPath(pathname); setMoreOpen(false); }
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMoreOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  return (
    <>
      {/* Desktop sidebar — vertical icon-tile nav, matching Coin's sidebar.
          No collapse toggle: at this width there's nothing worth reclaiming
          by collapsing, and Coin's own sidebar doesn't have one either. */}
      <aside className="hidden md:flex flex-col border-r border-border bg-card shrink-0 w-20">
        <div className="flex items-center justify-center p-3 pb-5">
          <Link href="/dashboard" className="w-8 h-8 bg-primary rounded-xl flex items-center justify-center shrink-0">
            <IndianRupee className="w-4 h-4 text-primary-foreground" />
          </Link>
        </div>

        <nav className="flex-1 p-1.5 space-y-0.5">
          {navItems.map(({ href, label, icon, badge, iconClass }) => (
            <NavItem
              key={href}
              href={href}
              label={label}
              icon={icon}
              variant="desktop"
              active={isActive(href)}
              badge={badge ? syncBadge : undefined}
              badgeTone={badge ? syncTone : undefined}
              iconClass={iconClass}
            />
          ))}

          {/* Subscription — desktop only */}
          <NavItem
            href="/pricing"
            label="Subscription"
            icon={Sparkles}
            variant="desktop"
            active={pathname === "/pricing"}
            iconClass="bg-primary/10 text-primary"
            badge="Pro"
          />

          {isAdmin && (
            <NavItem
              href="/admin"
              label="Admin"
              icon={ShieldCheck}
              variant="desktop"
              active={pathname.startsWith("/admin")}
              iconClass="bg-muted text-muted-foreground"
            />
          )}
        </nav>
      </aside>

      {/* Mobile bottom nav: four destinations plus More. */}
      <nav
        className="md:hidden fixed bottom-0 left-0 right-0 z-50 bg-card border-t border-border"
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="flex items-center justify-around px-1 py-2">
          {navItems.filter(i => i.mobile === "bar").map(({ href, label, mobileLabel, icon, badge }) => (
            <NavItem
              key={href}
              href={href}
              label={mobileLabel ?? label.split(" ")[0]}
              icon={icon}
              variant="mobile"
              active={isActive(href)}
              badge={badge ? syncBadge : undefined}
              badgeTone={badge ? syncTone : undefined}
            />
          ))}
          <NavItem href="#" label="More" icon={Menu} variant="mobile" active={moreActive || moreOpen} onClick={() => setMoreOpen(o => !o)} />
        </div>
      </nav>

      {/* More sheet: slides up above the bottom bar. */}
      <div
        className={cn(
          "md:hidden fixed inset-0 z-40 bg-black/40 transition-[opacity,visibility] duration-200",
          moreOpen ? "opacity-100 visible pointer-events-auto" : "opacity-0 invisible pointer-events-none",
        )}
        onClick={() => setMoreOpen(false)}
      />
      <div
        role="dialog"
        aria-label="More"
        className={cn(
          "md:hidden fixed left-0 right-0 z-40 bg-card border-t border-border rounded-t-2xl shadow-2xl transition-[transform,visibility] duration-200 ease-out",
          moreOpen ? "translate-y-0 visible" : "translate-y-[110%] invisible",
        )}
        style={{ bottom: "calc(4rem + env(safe-area-inset-bottom))" }}
      >
        <div className="flex items-center justify-between px-4 pt-3 pb-1">
          <p className="text-sm font-semibold">More</p>
          <button onClick={() => setMoreOpen(false)} className="p-1.5 rounded-lg hover:bg-muted" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <ul className="px-2 pb-3">
          {[...moreItems, ...moreExtras].map(({ href, label, icon: Icon, iconClass }) => (
            <li key={href}>
              <Link href={href} className={cn("flex items-center gap-3 px-2 py-2.5 rounded-xl active:bg-muted", isActive(href) && "bg-accent")}>
                <span className={cn("w-9 h-9 rounded-full flex items-center justify-center shrink-0", iconClass)}><Icon className="w-4 h-4" /></span>
                <span className="flex-1 text-sm font-medium">{label}</span>
                <ChevronRight className="w-4 h-4 text-muted-foreground" />
              </Link>
            </li>
          ))}
          <li>
            <button onClick={() => { setMoreOpen(false); setGuideOpen(true); }} className="w-full flex items-center gap-3 px-2 py-2.5 rounded-xl active:bg-muted text-left">
              <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 bg-emerald-100 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400"><BookOpen className="w-4 h-4" /></span>
              <span className="flex-1 text-sm font-medium">App guide</span>
              <ChevronRight className="w-4 h-4 text-muted-foreground" />
            </button>
          </li>
          {isAdmin && (
            <li>
              <Link href="/admin" className={cn("flex items-center gap-3 px-2 py-2.5 rounded-xl active:bg-muted", isActive("/admin") && "bg-accent")}>
                <span className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 bg-muted text-muted-foreground"><ShieldCheck className="w-4 h-4" /></span>
                <span className="flex-1 text-sm font-medium">Admin</span>
                <ChevronRight className="w-4 h-4 text-muted-foreground" />
              </Link>
            </li>
          )}
        </ul>
      </div>
      <GuidePanel open={guideOpen} onClose={() => setGuideOpen(false)} />
    </>
  );
}
