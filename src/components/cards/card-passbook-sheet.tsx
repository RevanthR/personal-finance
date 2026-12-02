"use client";

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { fmtDay, type CardOverview, type EntryKind } from "./cards-client";

const KIND_LABEL: Record<EntryKind, string> = {
  charge: "", refund: "Refund", payment: "Payment", fee: "Bank charges", cashback: "Cashback", adjustment: "Adjustment",
};
const reduces = (k: EntryKind, isCredit: boolean) => k === "refund" || k === "payment" || k === "cashback" || (k === "adjustment" && isCredit);

// A card's passbook (every charge, refund and payment, newest first) and
// its bank bills with how each compared to the app.
export function CardPassbookSheet({ open, onOpenChange, card, fmt }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  card: CardOverview;
  fmt: (v: number) => string;
}) {
  const bills = card.view.bills;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>{card.name}</DialogTitle></DialogHeader>

        {bills.length > 0 && (
          <div className="space-y-1.5">
            <p className="fin-label">Bills from the bank</p>
            {bills.map(b => (
              <div key={b.statementDate} className="rounded-lg border px-3 py-2 text-xs space-y-0.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium">{fmtDay(b.statementDate)} · due {fmtDay(b.dueDate)}</span>
                  <span className="font-semibold tabular-nums">{fmt(Math.round(b.totalDue))}</span>
                </div>
                <div className="flex items-center justify-between text-muted-foreground">
                  <span>{b.left > 0 ? `${fmt(Math.round(b.left))} left` : "Paid"}</span>
                  <span className={cn(Math.abs(b.difference) >= 1 && "text-warning")}>
                    {Math.abs(b.difference) >= 1 ? `App differed by ${fmt(Math.round(Math.abs(b.difference)))}` : "Matched the app"}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="space-y-1">
          <p className="fin-label">Passbook</p>
          {card.entries.length === 0 && <p className="text-sm text-muted-foreground py-4 text-center">Nothing recorded yet.</p>}
          {card.entries.slice(0, 200).map(e => {
            const minus = reduces(e.kind, e.isCredit);
            return (
              <div key={e.id} className="flex items-center justify-between gap-2 py-1.5 border-b border-border/50 last:border-0">
                <div className="min-w-0">
                  <p className="text-sm truncate">{e.name}</p>
                  <p className="text-[11px] text-muted-foreground">{fmtDay(e.date)}{KIND_LABEL[e.kind] ? ` · ${KIND_LABEL[e.kind]}` : ""}</p>
                </div>
                <span className={cn("text-sm tabular-nums shrink-0", minus && "text-positive")}>{minus ? "-" : "+"}{fmt(Math.round(e.amount))}</span>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
