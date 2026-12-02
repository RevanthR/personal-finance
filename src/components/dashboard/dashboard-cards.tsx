"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { ChevronRight } from "lucide-react";
import { statusBadge, fmtDay, type CardOverview } from "@/components/cards/cards-client";


// One line per card: what is left on the bank's bill and when it is due,
// plus what has been spent since. Details live on /cards.
function CardRow({ card, fmt }: { card: CardOverview; fmt: (v: number) => string }) {
  const router = useRouter();
  const v = card.view;
  const [busy, setBusy] = useState(false);
  const badge = statusBadge(card);
  const left = Math.round(v.leftToPay);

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

  const headline = card.billedWith ? v.spentSinceBill : v.bill ? left : v.owingNow;
  const line = card.billedWith ? `Spent, on ${card.billedWith.name}'s bill`
    : v.bill ? `Bill ${fmt(Math.round(v.bill.totalDue))} · due ${fmtDay(v.bill.dueDate)}${v.status === "paid" ? " · paid" : ""}`
    : "No bill yet";

  return (
    <div className={cn("rounded-xl border bg-card p-3", v.status === "overdue" && "border-negative/40")}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold truncate min-w-0">{card.name}</p>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-sm font-semibold tabular-nums">{fmt(Math.round(headline))}</span>
          <span className={cn("text-[10px] font-medium px-1.5 py-0.5 rounded-full", badge.tone)}>{badge.text}</span>
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground mt-0.5">{line}</p>
      {!card.billedWith && v.spentSinceBill > 0 && (
        <p className="text-[11px] text-muted-foreground">Spent since bill {fmt(Math.round(v.spentSinceBill))}</p>
      )}
      {v.bill && Math.abs(v.bill.difference) >= 1 && (
        <Link href={`/cards?check=${card.cardId}`} className="block text-[11px] text-warning mt-0.5">
          App differs from bank bill by {fmt(Math.round(Math.abs(v.bill.difference)))} · Check
        </Link>
      )}
      {left > 0 && (
        <Button size="sm" className="w-full h-8 text-xs mt-2" disabled={busy} onClick={pay}>
          Mark {fmt(left)} paid
        </Button>
      )}
    </div>
  );
}

export function DashboardCards({ cards, fmt }: { cards: CardOverview[]; fmt: (v: number) => string }) {
  const active = cards.filter(c => c.isActive);
  if (active.length === 0) return null;

  // Cards that need a look sort first.
  const rank = (c: CardOverview) => (c.billedWith ? 5 : { overdue: 0, due: 1, nobill: 3, paid: 4 }[c.view.status]);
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
