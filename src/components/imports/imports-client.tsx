"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { Mail, RefreshCw, Check, X, Landmark, Plus, Loader2, Inbox, Wallet, CreditCard } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Chip } from "@/components/ui/chip";
import { CategoryChipPicker } from "@/components/shared/category-chip-picker";
import { useCategoryPicker } from "@/hooks/use-category-picker";
import { Label } from "@/components/ui/label";
import { format } from "date-fns";

export type CCCard = { templateId: string; name: string; last4: string | null };
export type CustomCat = { id: string; name: string };
export type PossibleMatch = { id: string; name: string; amount: number; date: string };
export type MatchedEntry = { kind: "cc" | "recurring"; entryId: string | null; cardId: string | null; templateId: string; templateName: string; owed: number; alreadyPaid: number };
export type PaymentMethod = "CREDIT_CARD" | "UPI" | "DEBIT_CARD" | "OTHER";
export type TransactionType = "DEBIT" | "CREDIT" | "REFUND";

export interface ParsedTransactionItem {
  id: string;
  bank: string;
  amount: number;
  originalCurrency: string | null;
  originalAmount: number | null;
  merchant: string | null;
  last4: string | null;
  date: string;
  transactionTime: string | null;
  emailReceivedAt: string | null;
  rawSnippet: string;
  paymentMethod: PaymentMethod;
  transactionType: TransactionType;
  suggestedCcTemplateId: string | null;
  hint: "ownTransfer" | "salary" | null;
  suggestedSubcategory: string | null;
  possibleMatch: PossibleMatch | null;
  matchedEntry: MatchedEntry | null;
  learnedCategory: { category: string | null; customCategoryName: string | null; subCategory: string | null } | null;
}

const METHOD_LABEL: Record<PaymentMethod, string> = {
  CREDIT_CARD: "Credit Card",
  UPI: "UPI",
  DEBIT_CARD: "Debit Card",
  OTHER: "Other",
};

const CURRENCY_SYMBOLS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", AUD: "A$", CAD: "C$", SGD: "S$", AED: "AED " };

// Prefers a time the email explicitly stated for the transaction itself;
// falls back to when the email arrived (a proxy, not the real transaction
// time, so callers should mark it visually distinct) when Gemini couldn't
// find one stated.
function getDisplayTime(item: ParsedTransactionItem): { label: string; exact: boolean } | null {
  if (item.transactionTime && /^\d{1,2}:\d{2}$/.test(item.transactionTime)) {
    const [h, m] = item.transactionTime.split(":").map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return { label: format(d, "h:mm a"), exact: true };
  }
  if (item.emailReceivedAt) {
    return { label: format(new Date(item.emailReceivedAt), "h:mm a"), exact: false };
  }
  return null;
}

function TimeNote({ item }: { item: ParsedTransactionItem }) {
  const t = getDisplayTime(item);
  if (!t) return null;
  return <> · {t.exact ? t.label : `~${t.label} (email time)`}</>;
}

function FxEstimateNote({ item }: { item: ParsedTransactionItem }) {
  if (!item.originalCurrency || item.originalCurrency === "INR" || !item.originalAmount) return null;
  const symbol = CURRENCY_SYMBOLS[item.originalCurrency] ?? `${item.originalCurrency} `;
  return (
    <p className="text-xs text-warning bg-warning-bg border border-warning-border rounded-md px-2 py-1 mt-1">
      {symbol}{item.originalAmount.toLocaleString()} {item.originalCurrency} → ≈ ₹{item.amount.toLocaleString("en-IN")} (estimated, confirm against your statement)
    </p>
  );
}

// Google expires this app's Gmail access 7 days after connecting (OAuth
// app in Testing mode). From day 5, say when, so reconnecting is planned.
const GMAIL_TOKEN_DAYS = 7;
function ExpiryNotice({ connectedAt }: { connectedAt: string | null }) {
  // Computed once per mount; render must stay pure.
  const [now] = useState(() => Date.now());
  if (!connectedAt) return null;
  const expires = new Date(connectedAt).getTime() + GMAIL_TOKEN_DAYS * 86_400_000;
  if (expires - now > 2 * 86_400_000) return null;
  return (
    <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between rounded-lg border border-warning-border bg-warning-bg px-3 py-2.5">
      <p className="text-sm">Gmail access expires {format(new Date(expires), "EEE d MMM, h:mm a")}. Reconnect now to keep syncing.</p>
      <Button size="sm" variant="outline" asChild><a href="/api/gmail/connect">Reconnect</a></Button>
    </div>
  );
}

type SubCategorySuggestion = { category: string | null; customCategoryId: string | null; subCategory: string | null };

interface ImportsClientProps {
  gmail: {
    connected: boolean;
    connectedEmail: string | null;
    lastSyncAt: string | null;
    needsReauth: boolean;
    connectedAt: string | null;
    quotaHit: boolean;
    syncStatus: "NONE" | "REQUESTED" | "APPROVED";
    ccCards: CCCard[];
    customCategories: CustomCat[];
    subCategorySuggestions: SubCategorySuggestion[];
    autoAdded: { id: string; name: string; amount: number; date: string }[];
    pending: ParsedTransactionItem[];
  };
}

export function ImportsClient({ gmail }: ImportsClientProps) {
  const router = useRouter();
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ processed: number; total: number } | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [syncStatus, setSyncStatus] = useState(gmail.syncStatus);

  async function handleRequestAccess() {
    setRequesting(true);
    const res = await fetch("/api/gmail/sync-request", { method: "POST" });
    setRequesting(false);
    if (!res.ok) { toast.error("Failed to send request"); return; }
    setSyncStatus("REQUESTED");
    toast.success("Requested, you'll be able to connect once approved");
  }

  // Live-refresh (polling + focus/visibility) for the badge lives in the
  // shared useImportsBadge hook. Here, additionally pull the full list when
  // a gmail-sync push lands while this page is open, so a new transaction
  // shows up without a manual reload.
  useEffect(() => {
    const onSwMessage = (e: MessageEvent) => {
      if (e.data?.type === "gmail-sync-updated") router.refresh();
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    return () => navigator.serviceWorker?.removeEventListener("message", onSwMessage);
  }, [router]);

  // Optimistic review: a row disappears the moment it is acted on and the
  // request runs in the background. No full page refresh per tap (that
  // re-ran duplicate and bill matching for every pending item). On failure
  // the row comes back with an error.
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const submit: Submit = (id, body, done) => {
    setHidden(h => new Set(h).add(id));
    bumpSyncBadge(-1);
    fetch(`/api/gmail/parsed/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
      .then(async res => {
        if (res.ok) { if (done) toast.success(done); return; }
        const data = await res.json().catch(() => null);
        throw new Error(data?.error ?? "Something went wrong");
      })
      .catch((err: Error) => {
        setHidden(h => { const n = new Set(h); n.delete(id); return n; });
        bumpSyncBadge(1);
        toast.error(err.message);
      });
  };

  const grouped = useMemo(() => {
    const byDay = new Map<string, ParsedTransactionItem[]>();
    for (const item of gmail.pending) {
      if (hidden.has(item.id)) continue;
      const day = item.date.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day)!.push(item);
    }
    return [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [gmail.pending, hidden]);

  async function handleSync() {
    setSyncing(true);
    setSyncProgress(null);
    try {
      const res = await fetch("/api/gmail/sync", { method: "POST" });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => null);
        toast.error(data?.error ?? "Sync failed");
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let final: { type: string; synced?: number; error?: string } | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === "progress") setSyncProgress({ processed: msg.processed, total: msg.total });
          else final = msg;
        }
      }

      if (!final || final.type === "error") {
        toast.error(final?.error ?? "Sync failed");
      } else {
        toast.success((final.synced ?? 0) > 0 ? `Found ${final.synced} new transaction${final.synced === 1 ? "" : "s"}` : "No new transactions");
        router.refresh();
      }
    } catch {
      toast.error("Sync failed");
    } finally {
      setSyncing(false);
      setSyncProgress(null);
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    try {
      await fetch("/api/gmail/disconnect", { method: "DELETE" });
      toast.success("Gmail disconnected");
      router.refresh();
    } catch {
      toast.error("Failed to disconnect");
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Sync" subtitle="Transactions found in your Gmail, ready to review" />

      {gmail.connected && gmail.needsReauth && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5">
          <p className="text-sm">Gmail access expired, so new transactions aren&apos;t being fetched. Reconnect to resume.</p>
          <Button size="sm" asChild><a href="/api/gmail/connect">Reconnect Gmail</a></Button>
        </div>
      )}
      {gmail.connected && !gmail.needsReauth && <ExpiryNotice connectedAt={gmail.connectedAt} />}
      {gmail.connected && !gmail.needsReauth && gmail.quotaHit && (
        <p className="text-xs text-warning bg-warning-bg border border-warning-border rounded-md px-3 py-2">
          The AI reader hit its daily limit. Some emails will be read on the next sync.
        </p>
      )}

      {/* A horizontal bar, not a narrow stacked card — the connection status,
          last-synced note, and actions all sit in one row so the card uses
          the page's full width instead of being capped at a fixed width
          with the rest of the row left blank. */}
      <Card>
        <CardContent className="p-4">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-full bg-accent flex items-center justify-center shrink-0">
                <Mail className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium truncate">
                  {gmail.connected
                    ? `Connected${gmail.connectedEmail ? ` as ${gmail.connectedEmail}` : ""}`
                    : syncStatus === "REQUESTED" ? "Access requested" : syncStatus === "NONE" ? "Gmail sync not enabled" : "Gmail not connected"}
                </p>
                <p className="text-xs text-muted-foreground truncate">
                  {gmail.connected
                    ? gmail.lastSyncAt ? `Last synced ${format(new Date(gmail.lastSyncAt), "d MMM, h:mm a")}` : "Not synced yet"
                    : syncStatus === "REQUESTED"
                      ? "Waiting on approval, you'll be able to connect once it's granted."
                      : syncStatus === "NONE"
                        ? "Reads bank transaction alerts and suggests entries, nothing is added automatically. Access needs a quick approval first."
                        : "Reads bank transaction alerts and suggests entries, nothing is added automatically."}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2 shrink-0">
              {gmail.connected ? (
                <>
                  <Button size="sm" onClick={handleSync} disabled={syncing}>
                    <RefreshCw className={cn("w-3.5 h-3.5 mr-1.5", syncing && "animate-spin")} />
                    {syncing ? "Syncing..." : "Sync now"}
                  </Button>
                  <Button size="sm" variant="outline" onClick={handleDisconnect} disabled={disconnecting}>
                    {disconnecting && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                    {disconnecting ? "Disconnecting..." : "Disconnect"}
                  </Button>
                </>
              ) : syncStatus === "APPROVED" ? (
                // A real link, not client routing: this hops out to Google OAuth.
                <Button size="sm" asChild>
                  <a href="/api/gmail/connect">
                    <Mail className="w-3.5 h-3.5 mr-1.5" />
                    Connect Gmail
                  </a>
                </Button>
              ) : syncStatus === "REQUESTED" ? (
                <Button size="sm" variant="outline" disabled>
                  Pending approval
                </Button>
              ) : (
                <Button size="sm" onClick={handleRequestAccess} disabled={requesting}>
                  {requesting && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                  {requesting ? "Requesting..." : "Request Gmail Sync Access"}
                </Button>
              )}
            </div>
          </div>

          {syncing && (
            <div className="space-y-1 mt-3">
              <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-300 ease-out"
                  style={{
                    width: syncProgress
                      ? `${Math.round((syncProgress.processed / Math.max(syncProgress.total, 1)) * 100)}%`
                      : "6%",
                  }}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {syncProgress
                  ? `Checking email ${syncProgress.processed} of ${syncProgress.total}...`
                  : "Searching your inbox..."}
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      {gmail.autoAdded.length > 0 && <AutoAddedList items={gmail.autoAdded} />}

      {gmail.connected && grouped.length === 0 && (
        <EmptyState icon={Inbox} title="Nothing pending" description="You're all caught up." />
      )}

      {grouped.map(([day, items]) => (
        <div key={day} className="space-y-2">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide px-1">
            {format(new Date(day), "EEEE, d MMM")}
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3">
            {items.map(item => (
              <TransactionRow
                key={item.id}
                item={item}
                ccCards={gmail.ccCards}
                customCategories={gmail.customCategories}
                subCategorySuggestions={gmail.subCategorySuggestions}
                submit={submit}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

type Submit = (id: string, body: Record<string, unknown>, done?: string) => void;

// Lets the nav badge move with an optimistic review instead of waiting
// for its next poll (see useImportsBadge).
function bumpSyncBadge(delta: number) {
  window.dispatchEvent(new CustomEvent("sync-badge-delta", { detail: delta }));
}

function TransactionRow({ item, ccCards, customCategories, subCategorySuggestions, submit }: {
  item: ParsedTransactionItem;
  ccCards: CCCard[];
  customCategories: CustomCat[];
  subCategorySuggestions: SubCategorySuggestion[];
  submit: Submit;
}) {
  const [addAnyway, setAddAnyway] = useState(false);
  const dismissing = false;
  const settling = false;
  const hasSuggestion = !!item.possibleMatch || !!item.matchedEntry || !!item.hint;

  function handleDismiss() {
    submit(item.id, { action: "reject" });
  }

  function handleSettle() {
    if (!item.matchedEntry) return;
    submit(item.id, { action: "settle", entryId: item.matchedEntry.entryId ?? undefined, cardId: item.matchedEntry.cardId ?? undefined, amount: item.amount }, "Marked as paid");
  }

  if (item.hint && !item.possibleMatch && !addAnyway) {
    const why = item.hint === "salary"
      ? "Looks like your salary. It's already counted in this month's income."
      : "Looks like money moved between your own accounts, not spending.";
    return (
      <Card className="bg-muted/30">
        <CardContent className="p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">{item.merchant ?? item.bank}</p>
              <p className="text-xs text-muted-foreground">{item.bank} · {METHOD_LABEL[item.paymentMethod]}{item.last4 && ` · •• ${item.last4}`}<TimeNote item={item} /></p>
            </div>
            <p className="text-sm font-semibold shrink-0">₹{item.amount.toLocaleString("en-IN")}</p>
          </div>
          <div className="text-xs text-muted-foreground bg-background rounded-md p-2 border border-border">{why}</div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="destructive" onClick={handleDismiss}>
              <X className="w-3.5 h-3.5 mr-1" /> Dismiss
            </Button>
            <Button size="sm" variant="outline" onClick={() => setAddAnyway(true)}>
              <Plus className="w-3.5 h-3.5 mr-1" /> Add anyway
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (item.possibleMatch && !addAnyway) {
    return (
      <Card className="bg-muted/30">
        <CardContent className="p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">{item.merchant ?? item.bank}</p>
              <p className="text-xs text-muted-foreground">{item.bank} · {METHOD_LABEL[item.paymentMethod]}{item.last4 && ` · •• ${item.last4}`}<TimeNote item={item} /></p>
            </div>
            <p className="text-sm font-semibold shrink-0">₹{item.amount.toLocaleString("en-IN")}</p>
          </div>
          <FxEstimateNote item={item} />

          <div className="text-xs text-muted-foreground bg-background rounded-md p-2 border border-border break-words">
            Looks like you already added this: <span className="font-medium text-foreground">{item.possibleMatch.name}</span>, ₹{item.possibleMatch.amount.toLocaleString("en-IN")} on {format(new Date(item.possibleMatch.date), "d MMM")}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="default" onClick={() => setAddAnyway(true)} disabled={dismissing}>
              <Plus className="w-3.5 h-3.5 mr-1" /> Not the same, add anyway
            </Button>
            <Button size="sm" variant="destructive" onClick={handleDismiss} disabled={dismissing}>
              {dismissing ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <X className="w-3.5 h-3.5 mr-1" />}
              {dismissing ? "Dismissing..." : "Dismiss"}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (item.matchedEntry && !addAnyway) {
    const { templateName, owed, alreadyPaid } = item.matchedEntry;
    const outstanding = owed - alreadyPaid;
    const overBy = item.amount - outstanding;
    const isOverpayment = overBy > 0.5;
    const isFullPayment = overBy >= -0.5;
    return (
      <Card className="bg-accent/40">
        <CardContent className="p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm font-medium truncate">{item.merchant ?? item.bank}</p>
              <p className="text-xs text-muted-foreground">{item.bank} · {METHOD_LABEL[item.paymentMethod]}{item.last4 && ` · •• ${item.last4}`}<TimeNote item={item} /></p>
            </div>
            <p className="text-sm font-semibold shrink-0">₹{item.amount.toLocaleString("en-IN")}</p>
          </div>
          <div className="text-xs text-muted-foreground bg-background rounded-md p-2 border border-border break-words">
            Looks like a payment toward <span className="font-medium text-foreground">{templateName}</span>, ₹{outstanding.toLocaleString("en-IN")} owed
            {alreadyPaid > 0 ? `, ₹${alreadyPaid.toLocaleString("en-IN")} already paid` : ""}.
            {isOverpayment && ` Pays it off with ₹${overBy.toLocaleString("en-IN")} extra, credited toward next month's bill.`}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="default" onClick={handleSettle} disabled={settling || dismissing}>
              {settling ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Check className="w-3.5 h-3.5 mr-1" />}
              {settling ? "Marking..." : isFullPayment ? "Mark as paid" : "Record partial payment"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setAddAnyway(true)} disabled={settling || dismissing}>
              Not this, add as new expense
            </Button>
            <Button size="sm" variant="destructive" onClick={handleDismiss} disabled={settling || dismissing}>
              {dismissing ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <X className="w-3.5 h-3.5 mr-1" />}
              {dismissing ? "Dismissing..." : "Dismiss"}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  return <AddForm item={item} ccCards={ccCards} customCategories={customCategories} subCategorySuggestions={subCategorySuggestions} submit={submit} showBack={hasSuggestion && addAnyway} onBack={() => setAddAnyway(false)} />;
}

function AddForm({ item, ccCards, customCategories, subCategorySuggestions, submit, showBack, onBack }: {
  item: ParsedTransactionItem;
  ccCards: CCCard[];
  customCategories: CustomCat[];
  subCategorySuggestions: SubCategorySuggestion[];
  submit: Submit;
  showBack: boolean;
  onBack: () => void;
}) {
  const isIncome = item.transactionType === "CREDIT" || item.transactionType === "REFUND";
  // Payment method defaults to Gmail's guess but is user-overridable — it
  // was previously locked to item.paymentMethod with no way to correct a
  // misclassified UPI-vs-card charge before approving. Also defaults to
  // Card whenever a card was actually matched (suggestedCcTemplateId), not
  // just when Gemini's own paymentMethod guess says "creditCard" — an
  // exact last4 match is a harder signal than that guess, and trusting the
  // guess alone silently defaulted real card refunds to Cash/UPI whenever
  // Gemini misclassified paymentMethod despite last4 matching a real card.
  const [paymentMethod, setPaymentMethod] = useState<"CASH" | "CARD">(
    item.paymentMethod === "CREDIT_CARD" || item.suggestedCcTemplateId ? "CARD" : "CASH"
  );
  const isCC = paymentMethod === "CARD";
  const [ccTemplateId, setCCTemplateId] = useState(item.suggestedCcTemplateId ?? ccCards[0]?.templateId ?? "");
  // Same distinction (and same signal) the approve endpoint uses to skip
  // category and exclude this from Daily Spend — see the isCC && isIncome
  // branch in src/app/api/gmail/parsed/[id]/route.ts. Only used for the
  // message below; the endpoint re-derives it server-side rather than
  // trusting anything sent from here.
  const isCardRepayment = item.paymentMethod !== "CREDIT_CARD";
  // A remembered choice for this merchant (see src/lib/merchant-memory.ts)
  // wins over the generic Family default and Gemini's freeform sub-category
  // guess — either way, the chip row just surfaces a pre-fill, easily
  // overridden with a single tap.
  const learned = item.learnedCategory;
  const picker = useCategoryPicker({
    initialCategory: learned?.customCategoryName ? "" : (learned?.category ?? "MISCELLANEOUS"),
    initialCustomCategory: learned?.customCategoryName ?? "",
    initialSubCategory: learned?.subCategory ?? item.suggestedSubcategory ?? "",
    customCategories,
    subCategorySuggestions,
  });
  const [amount, setAmount] = useState(String(item.amount));
  const router = useRouter();
  // A card spend whose last 4 digits match none of the user's cards: offer
  // to add it in one tap (bank and last4 pre-filled). Creating it re-points
  // every pending import from that card (POST /api/credit-cards).
  const unknownCard = item.paymentMethod === "CREDIT_CARD" && !!item.last4 && !ccCards.some(c => c.last4 === item.last4);
  const [addingCard, setAddingCard] = useState(false);
  async function addCard() {
    setAddingCard(true);
    try {
      const res = await fetch("/api/credit-cards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: `${item.bank} ${item.last4}`.slice(0, 60), bank: item.bank, last4: item.last4 }),
      });
      if (!res.ok) { toast.error("Couldn't add card"); return; }
      toast.success("Card added. Set its statement date on Cards.");
      router.refresh();
    } finally {
      setAddingCard(false);
    }
  }
  const pendingAction = null as "approve" | "reject" | null;
  const loading = false;

  function act(action: "approve" | "reject") {
    const body: Record<string, unknown> = { action };
    if (action === "approve") {
      body.amount = parseFloat(amount);
      if (isCC) body.ccTemplateId = ccTemplateId;
      if (!isIncome) {
        body.category = picker.category || undefined;
        if (picker.customCategoryName.trim()) body.customCategory = picker.customCategoryName.trim();
        if (picker.subLabel.trim()) body.subCategory = picker.subLabel.trim();
      }
    }
    submit(item.id, body);
  }

  return (
    <Card>
      <CardContent className="p-3 space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{item.merchant ?? item.bank}</p>
            <p className="text-xs text-muted-foreground flex items-start gap-1">
              <Landmark className="w-3 h-3 shrink-0 mt-0.5" /> <span>{item.bank} · {METHOD_LABEL[item.paymentMethod]}{item.last4 && ` · •• ${item.last4}`}<TimeNote item={item} /></span>
            </p>
          </div>
          <input
            type="number"
            value={amount}
            onChange={e => setAmount(e.target.value)}
            className="w-20 sm:w-24 shrink-0 text-right text-sm font-semibold border border-border rounded-md px-2 py-1 bg-background"
          />
        </div>

        <FxEstimateNote item={item} />

        {unknownCard && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-accent px-2 py-1.5">
            <p className="text-xs">New card? {item.bank} •• {item.last4} isn&apos;t one of your cards.</p>
            <Button size="sm" variant="outline" onClick={addCard} disabled={addingCard}>
              {addingCard ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Plus className="w-3.5 h-3.5 mr-1" />}
              Add card
            </Button>
          </div>
        )}

        <div>
          <Label className="text-xs mb-1.5 block">Paid via</Label>
          <div className="flex flex-wrap gap-1.5">
            <Chip label="Cash/UPI" icon={Wallet} active={paymentMethod === "CASH"} onClick={() => setPaymentMethod("CASH")} />
            <Chip label="Card" icon={CreditCard} active={paymentMethod === "CARD"} onClick={() => setPaymentMethod("CARD")} />
          </div>
          {isCC && ccCards.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {ccCards.map(card => (
                <Chip key={card.templateId} label={card.name} active={ccTemplateId === card.templateId} onClick={() => setCCTemplateId(card.templateId)} />
              ))}
            </div>
          )}
        </div>

        {isIncome ? (
          <p className="text-xs text-warning bg-warning-bg border border-warning-border rounded-md px-2 py-1">
            {isCC
              ? (isCardRepayment
                  ? <>Looks like a payment toward this card&apos;s bill. This will reduce what&apos;s owed, no category needed.</>
                  : <>Looks like a refund or credit. This will reduce the card&apos;s bill instead of adding a charge.</>)
              : <>Looks like a credit or refund. This will be added as income (Other Income) instead of an expense.</>}
          </p>
        ) : (
          <CategoryChipPicker picker={picker} customCategories={customCategories} />
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          <Button size="sm" onClick={() => act("approve")} disabled={loading || (isCC && !ccTemplateId) || (!isIncome && !picker.hasCategory)}>
            {pendingAction === "approve" ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Check className="w-3.5 h-3.5 mr-1" />}
            {pendingAction === "approve" ? "Adding..." : "Add"}
          </Button>
          <Button size="sm" variant="destructive" onClick={() => act("reject")} disabled={loading}>
            {pendingAction === "reject" ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <X className="w-3.5 h-3.5 mr-1" />}
            {pendingAction === "reject" ? "Rejecting..." : "Reject"}
          </Button>
          {showBack && (
            <Button size="sm" variant="ghost" onClick={onBack} disabled={loading}>
              Back to match
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// Spends added without review because the merchant was filed the same way
// three times before (src/lib/gmail/auto-add.ts). Undo puts it back in
// the queue and removes the entry.
function AutoAddedList({ items }: { items: { id: string; name: string; amount: number; date: string }[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [undone, setUndone] = useState<Set<string>>(() => new Set());
  const visible = items.filter(i => !undone.has(i.id));
  if (visible.length === 0) return null;

  async function undo(id: string) {
    setUndone(u => new Set(u).add(id));
    const res = await fetch(`/api/gmail/parsed/${id}/undo`, { method: "POST" });
    if (!res.ok) {
      setUndone(u => { const n = new Set(u); n.delete(id); return n; });
      toast.error("Couldn't undo");
      return;
    }
    bumpSyncBadge(1);
    router.refresh();
  }

  return (
    <Card>
      <CardContent className="p-3 space-y-2">
        <button onClick={() => setOpen(o => !o)} className="w-full flex items-center justify-between text-sm">
          <span className="font-medium">Auto-added ({visible.length})</span>
          <span className="text-xs text-muted-foreground">{open ? "Hide" : "Show"}</span>
        </button>
        {!open && <p className="text-xs text-muted-foreground">Repeat merchants you file the same way are added for you. Undo any you don&apos;t want.</p>}
        {open && visible.map(i => (
          <div key={i.id} className="flex items-center justify-between gap-2 text-sm">
            <div className="min-w-0">
              <p className="truncate">{i.name}</p>
              <p className="text-[11px] text-muted-foreground">{format(new Date(i.date), "d MMM")}</p>
            </div>
            <span className="tabular-nums shrink-0">₹{i.amount.toLocaleString("en-IN")}</span>
            <Button size="sm" variant="ghost" className="h-7 text-xs shrink-0" onClick={() => undo(i.id)}>Undo</Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
