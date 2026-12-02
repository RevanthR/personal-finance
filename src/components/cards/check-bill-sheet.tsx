"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";

type Kind = "charge" | "refund" | "payment" | "fee" | "cashback" | "adjustment";
type Row = { id: string; date: string; name: string; amount: number; kind?: Kind };
type Check = {
  statementDate: string; cycleStart: string; previousBill: number | null;
  bank: number; logged: number; delta: number;
  entries: Row[]; rejected: Row[];
};
const minus = (k?: Kind) => k === "refund" || k === "payment" || k === "cashback" || k === "adjustment";
const KIND: Partial<Record<Kind, string>> = { refund: "refund", payment: "payment", fee: "bank charges", cashback: "cashback", adjustment: "adjustment" };
type OtherCard = { cardId: string; name: string };

const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

// The bank's bill next to what the app expected (previous bill plus this
// month's entries), with every entry listed, so the user can decide which
// side is wrong: remove or move an entry, add back an alert rejected in
// Sync, or accept the bank's figure (one entry closes the gap).
export function CheckBillSheet({ open, onOpenChange, cardId, cardName, otherCards, fmt }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  cardId: string;
  cardName: string;
  otherCards: OtherCard[];
  fmt: (v: number) => string;
}) {
  const router = useRouter();
  const [data, setData] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);

  async function fetchCheck(): Promise<{ data?: Check; error?: string }> {
    const res = await fetch(`/api/cards/${cardId}/reconcile`);
    const json = await res.json().catch(() => null);
    return res.ok ? { data: json } : { error: json?.error ?? "Couldn't load the bill" };
  }
  function apply(r: { data?: Check; error?: string }) {
    if (r.data) setData(r.data); else setError(r.error ?? null);
  }
  async function load() { apply(await fetchCheck()); }
  // Mounted only while open (see CardTile), so load once on mount.
  useEffect(() => {
    let alive = true;
    fetchCheck().then(r => { if (alive) apply(r); });
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(key: string, body: Record<string, unknown>) {
    setBusy(key);
    try {
      const res = await fetch(`/api/cards/${cardId}/reconcile`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) { toast.error((await res.json().catch(() => null))?.error ?? "Something went wrong"); return; }
      setMovingId(null);
      await load();
      router.refresh();
    } finally { setBusy(null); }
  }

  const d = data;
  const matched = d != null && Math.abs(d.delta) < 1;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[85dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Check bill: {cardName}</DialogTitle>
        </DialogHeader>
        {error && <p className="text-sm text-muted-foreground">{error}</p>}
        {!d && !error && <div className="py-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>}
        {d && (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Bill of {day(d.statementDate)}.{" "}
              {d.previousBill != null
                ? <>App: previous bill {fmt(Math.round(d.previousBill))} plus this month&apos;s entries below.</>
                : <>First bill the app knows: compared with spending since {day(d.cycleStart)}.</>}
            </p>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-muted/50 p-2">
                <p className="text-[11px] text-muted-foreground">In the app</p>
                <p className="text-sm font-semibold tabular-nums">{fmt(Math.round(d.logged))}</p>
              </div>
              <div className="rounded-lg bg-muted/50 p-2">
                <p className="text-[11px] text-muted-foreground">Bank bill</p>
                <p className="text-sm font-semibold tabular-nums">{fmt(Math.round(d.bank))}</p>
              </div>
              <div className={cn("rounded-lg p-2", matched ? "bg-positive-bg" : "bg-warning-bg")}>
                <p className="text-[11px] text-muted-foreground">Difference</p>
                <p className={cn("text-sm font-semibold tabular-nums", matched ? "text-positive" : "text-warning")}>
                  {matched ? "Matches" : `${d.delta > 0 ? "+" : "-"}${fmt(Math.round(Math.abs(d.delta)))}`}
                </p>
              </div>
            </div>
            {!matched && (
              <p className="text-xs text-muted-foreground">
                {d.delta > 0
                  ? "The bank billed more than the app has. Add back a missing charge below, or accept the bank's figure (usually fees, GST, interest or an EMI)."
                  : "The app has more than the bank billed. Look for an entry on the wrong card, a duplicate, or one the bank put on next month's bill."}
              </p>
            )}

            {d.rejected.length > 0 && (
              <div className="space-y-1.5">
                <p className="fin-label">Rejected in Sync for this card</p>
                {d.rejected.map(r => (
                  <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-dashed px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="text-sm truncate">{r.name}</p>
                      <p className="text-[11px] text-muted-foreground">{day(r.date)}</p>
                    </div>
                    <span className="text-sm tabular-nums shrink-0">{fmt(Math.round(r.amount))}</span>
                    <Button size="sm" variant="outline" className="h-7 text-xs shrink-0" disabled={!!busy} onClick={() => act(r.id, { action: "restore", parsedId: r.id })}>
                      {busy === r.id ? <Loader2 className="w-3 h-3 animate-spin" /> : "Add"}
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-1.5">
              <p className="fin-label">Entries this month ({d.entries.length})</p>
              {d.entries.map(c => (
                <div key={c.id} className="rounded-lg border px-2.5 py-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm truncate">{c.name}</p>
                      <p className="text-[11px] text-muted-foreground">{day(c.date)}{c.kind && KIND[c.kind] ? ` · ${KIND[c.kind]}` : ""}</p>
                    </div>
                    <span className={cn("text-sm tabular-nums shrink-0", minus(c.kind) && "text-positive")}>{minus(c.kind) ? "-" : ""}{fmt(Math.round(c.amount))}</span>
                    <div className="flex gap-1 shrink-0">
                      {otherCards.length > 0 && (
                        <Button size="sm" variant="ghost" className="h-7 text-xs px-2" disabled={!!busy} onClick={() => setMovingId(movingId === c.id ? null : c.id)}>Move</Button>
                      )}
                      <Button size="sm" variant="ghost" className="h-7 text-xs px-2 text-negative" disabled={!!busy} onClick={() => act(c.id, { action: "remove", itemId: c.id })}>
                        {busy === c.id ? <Loader2 className="w-3 h-3 animate-spin" /> : "Remove"}
                      </Button>
                    </div>
                  </div>
                  {movingId === c.id && (
                    <div className="flex flex-wrap gap-1.5">
                      {otherCards.map(o => (
                        <Button key={o.cardId} size="sm" variant="outline" className="h-7 text-xs" disabled={!!busy}
                          onClick={() => act(c.id, { action: "move", itemId: c.id, toCardId: o.cardId })}>
                          To {o.name}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div className="flex flex-wrap gap-2 pt-1">
              {!matched && (
                <Button size="sm" disabled={!!busy}
                  onClick={() => act("accept", { action: "acceptBank", delta: Math.round(d.delta * 100) / 100, statementDate: d.statementDate })}>
                  {busy === "accept" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Bank is right"}
                </Button>
              )}
              <Button size="sm" variant={matched ? "default" : "outline"} onClick={() => onOpenChange(false)}>
                {matched ? "Done" : "Close"}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
