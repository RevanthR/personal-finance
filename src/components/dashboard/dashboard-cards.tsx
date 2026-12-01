"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { ChevronRight } from "lucide-react";
import type { CardOverview } from "@/components/cards/cards-client";

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}
function daysUntil(iso: string | null): number | null {
  if (!iso) return null;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  return Math.round((new Date(iso).getTime() - today.getTime()) / 86400000);
}

function dueText(iso: string | null): string {
  const d = daysUntil(iso);
  if (d == null) return "";
  if (d < 0) return `${-d}d overdue`;
  if (d === 0) return "due today";
  return `due in ${d}d`;
}

// One card, three facts: what is owed now, the bill it comes from, and
// what has been spent since that bill. The bank's statement email fills
// the bill in automatically; until it arrives the bill is an estimate.
function CardRow({ card, fmt }: { card: CardOverview; fmt: (v: number) => string }) {
  const router = useRouter();
  const s = card.status;
  const [busy, setBusy] = useState(false);
  const owed = Math.round(s.statementBalance + s.pastDue);
  const bill = Math.round(s.statementGross);
  const paidSoFar = Math.max(0, bill - Math.round(s.statementBalance));
  const spentSince = Math.round(s.unbilledSpends);

  async function pay() {
    setBusy(true);
    try {
      const res = await fetch(`/api/cards/${card.cardId}/pay`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ full: true }),
      });
      if (!res.ok) { toast.error((await res.json().catch(() => ({}))).error ?? "Something went wrong"); return; }
      router.refresh();
    } finally { setBusy(false); }
  }

  const badge =
    s.status === "pastdue" ? { label: dueText(s.paymentDueDate) || "Overdue", tone: "bg-negative-bg text-negative" }
    : s.status === "confirmed" ? { label: dueText(s.paymentDueDate) || "Due", tone: "bg-warning-bg text-warning" }
    : s.status === "awaiting" ? { label: "Estimate", tone: "bg-muted text-muted-foreground" }
    : s.status === "paid" ? { label: "Paid", tone: "bg-positive-bg text-positive" }
    : { label: "No bill yet", tone: "bg-muted text-muted-foreground" };

  const billLine =
    s.status === "unconfigured" ? "Set a statement date to track bills"
    : s.status === "open" ? "First bill not generated yet"
    : s.status === "paid" ? `Bill ${fmt(bill)} paid`
    : s.status === "awaiting" ? `Bill estimate${s.paymentDueDate ? ` · due ${fmtDate(s.paymentDueDate)}` : ""} · bank statement not in yet`
    : `Bill ${fmt(bill)}${paidSoFar > 0 ? `, ${fmt(paidSoFar)} paid` : ""}${s.paymentDueDate ? ` · due ${fmtDate(s.paymentDueDate)}` : ""}`;

  const headline = s.status === "open" || s.status === "unconfigured" ? spentSince : owed;
  const canPay = (s.status === "confirmed" || s.status === "pastdue" || s.status === "awaiting") && owed > 0;

  return (
    <div className={cn("rounded-xl border bg-card p-3", s.status === "pastdue" && "border-negative/40")}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold truncate min-w-0">{card.name}</p>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-sm font-semibold tabular-nums">{s.status === "awaiting" ? "~" : ""}{fmt(headline)}</span>
          <span className={cn("text-[10px] font-medium px-1.5 py-0.5 rounded-full", badge.tone)}>{badge.label}</span>
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground mt-0.5">{billLine}</p>
      {spentSince > 0 && s.status !== "open" && s.status !== "unconfigured" && (
        <p className="text-[11px] text-muted-foreground">Spent since bill {fmt(spentSince)}</p>
      )}
      {s.reconciliation && (
        <Link href={`/cards?check=${card.cardId}`} className="block text-[11px] text-warning mt-0.5">
          App differs from bank bill by {fmt(Math.round(Math.abs(s.reconciliation.delta)))} · Check
        </Link>
      )}
      {canPay && (
        <Button size="sm" className="w-full h-8 text-xs mt-2" disabled={busy} onClick={pay}>
          Mark {fmt(owed)} paid
        </Button>
      )}
    </div>
  );
}

export function DashboardCards({ cards, fmt }: { cards: CardOverview[]; fmt: (v: number) => string }) {
  const active = cards.filter(c => c.isActive);
  if (active.length === 0) return null;

  // Cards that need a look sort first.
  const rank = (c: CardOverview) => ({ pastdue: 0, confirmed: 1, awaiting: 2, open: 3, unconfigured: 3, paid: 4 }[c.status.status]);
  const sorted = [...active].sort((a, b) => rank(a) - rank(b));

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between px-0.5">
        <p className="fin-label">Cards</p>
        <Link href="/cards" className="text-xs text-muted-foreground hover:text-primary flex items-center gap-0.5">
          All cards <ChevronRight className="w-3 h-3" />
        </Link>
      </div>
      {sorted.map(card => <CardRow key={card.cardId} card={card} fmt={fmt} />)}
    </div>
  );
}
