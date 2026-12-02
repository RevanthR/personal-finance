"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { formatCurrency, cn } from "@/lib/utils";
import { usePrivacy } from "@/contexts/privacy-context";
import { toast } from "sonner";
import { Plus, Pencil, Trash2, CreditCard, ChevronRight } from "lucide-react";
import { CheckBillSheet } from "./check-bill-sheet";
import { CardPassbookSheet } from "./card-passbook-sheet";

// ── Types (dates arrive as ISO strings after server serialisation) ───────────
// Mirrors CardOverview in src/lib/cards-db.ts; rules in src/lib/card-ledger.ts.

export type EntryKind = "charge" | "refund" | "payment" | "fee" | "cashback" | "adjustment";
export type CardEntryRow = { id: string; date: string; amount: number; kind: EntryKind; name: string; isCredit: boolean; isCardRepayment: boolean };
export type BillLineView = {
  statementDate: string; dueDate: string; totalDue: number; minimumDue: number | null;
  appTotal: number; difference: number; paid: number; left: number;
};
export type CardViewData = {
  status: "nobill" | "paid" | "due" | "overdue";
  owingNow: number;
  bill: BillLineView | null;
  leftToPay: number;
  paidSinceBill: number;
  spentSinceBill: number;
  bills: BillLineView[];
};
type Status = {
  status: "unconfigured" | "open" | "awaiting" | "confirmed" | "paid" | "pastdue";
  statementBalance: number; statementGross: number; statementConfirmed: boolean; statementEstimated: number;
  unbilledSpends: number; pastDue: number; currentBalance: number;
  availableCredit: number | null; utilisation: number | null;
  cycleOpenDate: string | null; lastStatementDate: string | null; paymentDueDate: string | null;
  reconciliation: { logged: number; statement: number; delta: number } | null;
  unpaidStatements: { statementDate: string; dueDate: string; outstanding: number; confirmed: boolean }[];
};
export type CardOverview = {
  cardId: string;
  templateId: string;
  name: string;
  bank: string | null;
  network: string | null;
  last4: string | null;
  statementDay: number | null;
  dueDateDay: number | null;
  creditLimit: number | null;
  isActive: boolean;
  billedWith: { cardId: string; name: string } | null;
  view: CardViewData;
  status: Status;
  entries: CardEntryRow[];
};

export function fmtDay(iso: string | null): string {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
}
export function dueText(iso: string | null): string {
  if (!iso) return "";
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const d = Math.round((new Date(iso).getTime() - today.getTime()) / 86400000);
  return d < 0 ? `${-d}d overdue` : d === 0 ? "due today" : `due in ${d}d`;
}

const NETWORK_ACCENT: Record<string, string> = {
  Visa: "bg-slate-100 text-slate-600 dark:bg-slate-400/10 dark:text-slate-300",
  Mastercard: "bg-red-50 text-red-500 dark:bg-red-500/10 dark:text-red-400",
  Rupay: "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400",
  Amex: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400",
};

export function statusBadge(card: CardOverview): { text: string; tone: string } {
  const v = card.view;
  if (card.billedWith) return { text: `Billed with ${card.billedWith.name}`, tone: "bg-muted text-muted-foreground" };
  if (v.status === "overdue") return { text: dueText(v.bill?.dueDate ?? null) || "Overdue", tone: "bg-negative-bg text-negative" };
  if (v.status === "due") return { text: dueText(v.bill?.dueDate ?? null) || "Due", tone: "bg-warning-bg text-warning" };
  if (v.status === "paid") return { text: "Paid", tone: "bg-positive-bg text-positive" };
  return { text: "No bill yet", tone: "bg-muted text-muted-foreground" };
}

// ── One card ────────────────────────────────────────────────────────────────

function CardTile({ card, otherCards, onEdit, onDelete, onChanged }: {
  card: CardOverview;
  otherCards: { cardId: string; name: string }[];
  onEdit: () => void;
  onDelete: () => void;
  onChanged: () => void;
}) {
  const { hidden } = usePrivacy();
  const fmt = (v: number) => (hidden ? "••••" : formatCurrency(v));
  const v = card.view;
  const bill = v.bill;
  const badge = statusBadge(card);

  const [busy, setBusy] = useState(false);
  const [paying, setPaying] = useState(false);
  const [payInput, setPayInput] = useState("");
  const [enteringBill, setEnteringBill] = useState(false);
  const [billAmount, setBillAmount] = useState("");
  const [billDue, setBillDue] = useState("");
  const [showPassbook, setShowPassbook] = useState(false);
  // /cards?check=<cardId> (from the dashboard) opens the bill check.
  const [checking, setChecking] = useState(useSearchParams().get("check") === card.cardId);

  async function post(path: string, body: unknown): Promise<boolean> {
    setBusy(true);
    try {
      const res = await fetch(`/api/cards/${card.cardId}/${path}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!res.ok) { toast.error((await res.json().catch(() => ({}))).error ?? "Something went wrong"); return false; }
      onChanged();
      return true;
    } finally { setBusy(false); }
  }

  function payPart() {
    const n = parseFloat(payInput);
    if (n > 0) post("pay", { amount: n }).then(ok => ok && setPaying(false));
  }
  function saveBill() {
    const n = parseFloat(billAmount);
    if (!(n >= 0) || !billDue) { toast.error("Enter the bill amount and due date"); return; }
    post("bill", { totalDue: n, dueDate: billDue }).then(ok => ok && setEnteringBill(false));
  }

  const utilPct = card.creditLimit ? Math.round((Math.max(0, v.owingNow) / card.creditLimit) * 100) : null;

  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="font-semibold text-sm truncate">{card.name}</p>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {[card.bank, card.last4 && `•• ${card.last4}`].filter(Boolean).join(" · ") || "No details"}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {card.network && (
              <Badge className={cn("text-xs border-0", NETWORK_ACCENT[card.network] ?? "bg-muted text-muted-foreground")}>{card.network}</Badge>
            )}
            <span className={cn("text-[11px] font-medium px-2 py-0.5 rounded-full", badge.tone)}>{badge.text}</span>
          </div>
        </div>

        {card.billedWith ? (
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Spent, on {card.billedWith.name}&apos;s bill</span>
            <span className="font-semibold tabular-nums">{fmt(Math.round(v.spentSinceBill))}</span>
          </div>
        ) : (
          <>
            {/* Owing now */}
            <div>
              <p className="text-xs text-muted-foreground">Owing now</p>
              <p className="text-xl font-bold tabular-nums mt-0.5">{fmt(Math.round(v.owingNow))}</p>
            </div>

            {/* The bill */}
            {bill ? (
              <div className={cn("rounded-lg px-3 py-2.5 space-y-1", v.status === "overdue" ? "bg-negative-bg/50" : v.status === "paid" ? "bg-muted/40" : "bg-warning-bg/40")}>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Bill of {fmtDay(bill.statementDate)} · due {fmtDay(bill.dueDate)}</span>
                  <span className="font-semibold tabular-nums">{fmt(Math.round(bill.totalDue))}</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Paid {fmt(Math.round(bill.paid))}</span>
                  <span className={cn("font-semibold tabular-nums", v.leftToPay > 0 ? (v.status === "overdue" ? "text-negative" : "text-foreground") : "text-positive")}>
                    {v.leftToPay > 0 ? `${fmt(Math.round(v.leftToPay))} left` : "Paid in full"}
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No bill yet. It appears here when the bank&apos;s statement email arrives.</p>
            )}

            {/* Spent since the bill */}
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">{bill ? "Spent since bill" : "Spent so far"}</span>
              <span className="font-semibold tabular-nums">{fmt(Math.round(v.spentSinceBill))}</span>
            </div>

            {/* App vs bank */}
            {bill && (
              <button onClick={() => setChecking(true)} className={cn(
                "w-full flex items-center justify-between gap-2 text-xs rounded-lg px-3 py-2 text-left",
                Math.abs(bill.difference) >= 1 ? "bg-warning-bg/60" : "bg-muted/40",
              )}>
                <span className="text-muted-foreground">
                  {Math.abs(bill.difference) >= 1 ? <>App {fmt(Math.round(bill.appTotal))} vs bank {fmt(Math.round(bill.totalDue))}</> : <>Matches the bank bill</>}
                </span>
                <span className={cn("font-medium shrink-0", Math.abs(bill.difference) >= 1 ? "text-warning" : "text-muted-foreground")}>
                  {Math.abs(bill.difference) >= 1 ? `${bill.difference > 0 ? "+" : "-"}${fmt(Math.round(Math.abs(bill.difference)))} · Check` : "Check"}
                </span>
              </button>
            )}

            {utilPct != null && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-muted-foreground">Limit used</span>
                  <span className="font-medium tabular-nums">{utilPct}% of {fmt(card.creditLimit!)}</span>
                </div>
                <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                  <div className={cn("h-full rounded-full", utilPct >= 90 ? "bg-negative" : utilPct >= 70 ? "bg-warning" : "bg-primary")}
                    style={{ width: `${Math.min(100, Math.max(2, utilPct))}%` }} />
                </div>
              </div>
            )}

            {/* Actions */}
            {v.leftToPay > 0 && !paying && (
              <div className="flex gap-2">
                <Button size="sm" className="flex-1 h-9 text-xs" disabled={busy} onClick={() => post("pay", { full: true })}>
                  Mark {fmt(Math.round(v.leftToPay))} paid
                </Button>
                <Button size="sm" variant="outline" className="flex-1 h-9 text-xs" onClick={() => { setPayInput(""); setPaying(true); }}>
                  Paid part
                </Button>
              </div>
            )}
            {paying && (
              <div className="flex gap-2">
                <Input type="number" min={0} value={payInput} onChange={e => setPayInput(e.target.value)} autoFocus placeholder="Amount paid" className="h-9 text-sm"
                  onKeyDown={e => { if (e.key === "Enter") payPart(); if (e.key === "Escape") setPaying(false); }} />
                <Button size="sm" className="h-9 text-xs shrink-0" disabled={busy} onClick={payPart}>Save</Button>
                <Button size="sm" variant="ghost" className="h-9 text-xs shrink-0" onClick={() => setPaying(false)}>Cancel</Button>
              </div>
            )}
            {enteringBill && (
              <div className="space-y-2 rounded-lg border p-2.5">
                <p className="text-xs text-muted-foreground">Only needed if the bank&apos;s statement email has no amount.</p>
                <div className="flex gap-2">
                  <Input type="number" min={0} value={billAmount} onChange={e => setBillAmount(e.target.value)} autoFocus placeholder="Total due" className="h-9 text-sm" />
                  <Input type="date" value={billDue} onChange={e => setBillDue(e.target.value)} className="h-9 text-sm" />
                </div>
                <div className="flex gap-2">
                  <Button size="sm" className="h-8 text-xs" disabled={busy} onClick={saveBill}>Save bill</Button>
                  <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={() => setEnteringBill(false)}>Cancel</Button>
                </div>
              </div>
            )}
          </>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between pt-1 border-t border-border/60">
          <button onClick={() => setShowPassbook(true)} className="text-xs text-muted-foreground hover:text-primary flex items-center gap-0.5">
            Passbook & bills <ChevronRight className="w-3 h-3" />
          </button>
          <div className="flex items-center gap-3">
            {!card.billedWith && !enteringBill && (
              <button onClick={() => setEnteringBill(true)} className="text-xs text-muted-foreground hover:text-foreground">Enter bill</button>
            )}
            {v.paidSinceBill > 0 && (
              <button className="text-xs text-muted-foreground hover:text-foreground" disabled={busy} onClick={() => post("pay", { unpay: true })}>Undo pay</button>
            )}
            <button onClick={onEdit} className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"><Pencil className="w-3 h-3" /> Edit</button>
            <button onClick={onDelete} className="text-muted-foreground hover:text-negative" aria-label="Remove card"><Trash2 className="w-3.5 h-3.5" /></button>
          </div>
        </div>
      </CardContent>

      {checking && (
        <CheckBillSheet open={checking} onOpenChange={setChecking} cardId={card.cardId} cardName={card.name} otherCards={otherCards} fmt={fmt} />
      )}
      {showPassbook && (
        <CardPassbookSheet open={showPassbook} onOpenChange={setShowPassbook} card={card} fmt={fmt} />
      )}
    </Card>
  );
}

// ── Add / edit dialog ───────────────────────────────────────────────────────

const NETWORKS = ["Visa", "Mastercard", "Rupay", "Amex"] as const;

function CardFormDialog({ open, onOpenChange, existing, parents, onSaved }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  existing?: CardOverview;
  /** Cards this one could be billed with. */
  parents: { cardId: string; name: string }[];
  onSaved: () => void;
}) {
  const [name, setName] = useState(existing?.name ?? "");
  const [bank, setBank] = useState(existing?.bank ?? "");
  const [network, setNetwork] = useState<string>(existing?.network ?? "");
  const [last4, setLast4] = useState(existing?.last4 ?? "");
  const [limit, setLimit] = useState(existing?.creditLimit != null ? String(existing.creditLimit) : "");
  const [billedWith, setBilledWith] = useState<string>(existing?.billedWith?.cardId ?? "");
  const [opening, setOpening] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!name.trim()) { toast.error("Name is required"); return; }
    if (last4 && !/^\d{4}$/.test(last4)) { toast.error("Last 4 digits must be 4 numbers"); return; }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        bank: bank.trim() || (existing ? null : undefined),
        network: (network || (existing ? null : undefined)) as string | null | undefined,
        last4: last4.trim() || (existing ? null : undefined),
        creditLimit: limit ? parseFloat(limit) : (existing ? null : undefined),
      };
      const res = existing
        ? await fetch(`/api/credit-cards/${existing.cardId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, billedWithCardId: billedWith || null, ...(opening ? { openingBalance: parseFloat(opening) } : {}) }) })
        : await fetch("/api/credit-cards", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) { toast.error((await res.json().catch(() => ({}))).error ?? "Could not save"); return; }
      if (!existing && (billedWith || opening)) {
        const created = await res.json();
        await fetch(`/api/credit-cards/${created.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ billedWithCardId: billedWith || null, ...(opening ? { openingBalance: parseFloat(opening) } : {}) }) });
      }
      toast.success(existing ? "Card updated" : "Card added");
      onOpenChange(false);
      onSaved();
    } finally { setSaving(false); }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>{existing ? "Edit card" : "Add a card"}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Name</Label>
            <Input value={name} onChange={e => setName(e.target.value)} placeholder="Amazon Pay ICICI" className="h-9 mt-1" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs">Bank</Label>
              <Input value={bank} onChange={e => setBank(e.target.value)} placeholder="ICICI" className="h-9 mt-1" />
            </div>
            <div>
              <Label className="text-xs">Last 4 digits</Label>
              <Input value={last4} onChange={e => setLast4(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" placeholder="0000" className="h-9 mt-1" />
            </div>
          </div>
          <div>
            <Label className="text-xs">Network</Label>
            <div className="flex gap-1.5 mt-1">
              {NETWORKS.map(n => (
                <button key={n} type="button" onClick={() => setNetwork(network === n ? "" : n)}
                  className={cn("flex-1 h-8 text-xs rounded-md border transition-colors",
                    network === n ? "border-primary bg-primary/10 text-primary font-medium" : "border-border text-muted-foreground hover:border-foreground/30")}>
                  {n}
                </button>
              ))}
            </div>
          </div>
          <div>
            <Label className="text-xs">Credit limit</Label>
            <Input type="number" min={0} value={limit} onChange={e => setLimit(e.target.value)} placeholder="Optional" className="h-9 mt-1" />
          </div>
          {parents.length > 0 && (
            <div>
              <Label className="text-xs">Billed with another card?</Label>
              <p className="text-[11px] text-muted-foreground">For a card that shares one statement with another (e.g. a UPI RuPay card on the same account).</p>
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                <button type="button" onClick={() => setBilledWith("")}
                  className={cn("h-8 px-3 text-xs rounded-md border", billedWith === "" ? "border-primary bg-primary/10 text-primary font-medium" : "border-border text-muted-foreground")}>
                  Its own bill
                </button>
                {parents.map(p => (
                  <button key={p.cardId} type="button" onClick={() => setBilledWith(p.cardId)}
                    className={cn("h-8 px-3 text-xs rounded-md border", billedWith === p.cardId ? "border-primary bg-primary/10 text-primary font-medium" : "border-border text-muted-foreground")}>
                    {p.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!billedWith && !existing?.view.bill && (
            <div>
              <Label className="text-xs">Owed on this card today</Label>
              <Input type="number" value={opening} onChange={e => setOpening(e.target.value)} placeholder="Optional, until the first bill arrives" className="h-9 mt-1" />
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">Statement and due dates are picked up from the bank&apos;s statement emails.</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} className="h-9">Cancel</Button>
          <Button onClick={save} disabled={saving} className="h-9">{saving ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Screen ──────────────────────────────────────────────────────────────────

export function CardsClient({ cards: initial }: { cards: CardOverview[] }) {
  const router = useRouter();
  const [cards, setCards] = useState(initial);
  const [prevInitial, setPrevInitial] = useState(initial);
  if (initial !== prevInitial) { setPrevInitial(initial); setCards(initial); }
  const [showAdd, setShowAdd] = useState(false);
  const [editing, setEditing] = useState<CardOverview | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<CardOverview | null>(null);

  const active = cards.filter(c => c.isActive);
  // Cards with their own bill first, most owed first; linked cards after.
  const sorted = [...active].sort((a, b) => Number(!!a.billedWith) - Number(!!b.billedWith) || b.view.owingNow - a.view.owingNow);
  const refresh = () => router.refresh();
  const parentsFor = (c?: CardOverview) => active.filter(p => p.cardId !== c?.cardId && !p.billedWith).map(p => ({ cardId: p.cardId, name: p.name }));

  async function doDelete(card: CardOverview) {
    setConfirmDelete(null);
    setCards(prev => prev.filter(c => c.cardId !== card.cardId));
    const res = await fetch(`/api/credit-cards/${card.cardId}`, { method: "DELETE" });
    if (!res.ok) { toast.error("Could not remove card"); setCards(initial); return; }
    toast.success("Card removed");
    router.refresh();
  }

  return (
    <div>
      <PageHeader
        title="Cards"
        subtitle="What you owe, the bank's latest bill, and what you've spent since."
        action={<Button size="sm" onClick={() => setShowAdd(true)} className="h-9"><Plus className="w-4 h-4 mr-1" /> Add card</Button>}
      />

      {active.length === 0 ? (
        <EmptyState
          icon={CreditCard}
          title="No cards yet"
          description="Add a card. Charges, payments and bills flow in from Sync."
          action={<Button onClick={() => setShowAdd(true)}><Plus className="w-4 h-4 mr-1" /> Add card</Button>}
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {sorted.map(card => (
            <CardTile
              key={card.cardId}
              card={card}
              otherCards={active.filter(c => c.cardId !== card.cardId).map(c => ({ cardId: c.cardId, name: c.name }))}
              onEdit={() => setEditing(card)}
              onDelete={() => setConfirmDelete(card)}
              onChanged={refresh}
            />
          ))}
        </div>
      )}

      {showAdd && <CardFormDialog open={showAdd} onOpenChange={setShowAdd} parents={parentsFor()} onSaved={refresh} />}
      {editing && <CardFormDialog open onOpenChange={o => !o && setEditing(null)} existing={editing} parents={parentsFor(editing)} onSaved={refresh} />}

      {confirmDelete && (
        <Dialog open onOpenChange={o => !o && setConfirmDelete(null)}>
          <DialogContent className="max-w-sm">
            <DialogHeader><DialogTitle>Remove {confirmDelete.name}?</DialogTitle></DialogHeader>
            <p className="text-sm text-muted-foreground">The card is hidden from view. Its bills and passbook stay.</p>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmDelete(null)} className="h-9">Cancel</Button>
              <Button variant="destructive" onClick={() => doDelete(confirmDelete)} className="h-9">Remove</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
