// Credit cards as a passbook, the way a bank shows them.
//
// Every movement on a card is one entry: a charge or fee adds to what is
// owed; a refund, cashback or payment takes it off; an adjustment goes
// either way. The bank's statement ("bill") is the only source of a bill
// amount; the app never estimates one. Each new bill also re-anchors the
// card: what is owed now = latest bill + every entry dated after it. So a
// mistake in the logged entries can only ever affect one month, never pile
// up.
//
// Dates are date-only values stored as UTC midnight. An entry dated on the
// bill's own date belongs to that bill (bank statement periods include the
// last day), which covers a payment made on the statement day.

export type EntryKind = "charge" | "refund" | "payment" | "fee" | "cashback" | "adjustment";

export type LedgerEntry = {
  id?: string;
  date: Date | string;
  amount: number; // always positive
  kind: EntryKind;
  /** Adjustments only: true reduces what is owed. */
  credit?: boolean;
};

export type Bill = {
  statementDate: Date | string;
  dueDate: Date | string;
  totalDue: number;
  minimumDue?: number | null;
};

const DAY = 86_400_000;
/** A bill short by at most this (or 1% of it, whichever is smaller) after a payment counts as paid. */
const PAID_TOLERANCE = 100;
const r2 = (n: number) => Math.round(n * 100) / 100;
const t = (d: Date | string) => new Date(d).getTime();

/** Classify a stored AdHocItem card row. */
export function entryKindOf(row: { isCredit: boolean; isCardRepayment: boolean; cardEntryKind?: string | null }): EntryKind {
  if (row.isCardRepayment) return "payment";
  const k = row.cardEntryKind;
  if (k === "fee" || k === "cashback" || k === "adjustment") return k;
  return row.isCredit ? "refund" : "charge";
}

/** How an entry changes what is owed. */
export function owedDelta(e: LedgerEntry): number {
  switch (e.kind) {
    case "charge":
    case "fee":
      return e.amount;
    case "refund":
    case "cashback":
    case "payment":
      return -e.amount;
    case "adjustment":
      return e.credit ? -e.amount : e.amount;
  }
}

/** Spending (not payments): what a month's budget should count. */
export function spendDelta(e: LedgerEntry): number {
  return e.kind === "payment" ? 0 : owedDelta(e);
}

const sum = (xs: LedgerEntry[], f: (e: LedgerEntry) => number) => r2(xs.reduce((s, e) => s + f(e), 0));

export type BillLine = {
  statementDate: Date;
  dueDate: Date;
  totalDue: number;
  minimumDue: number | null;
  /** What the app's own entries say this bill should be. */
  appTotal: number;
  /** totalDue - appTotal. Positive: the bank billed more than the app has. */
  difference: number;
  /** Payments made after this bill and before the next one. */
  paid: number;
  left: number;
};

function leftOn(totalDue: number, paid: number): number {
  if (totalDue <= 0) return 0;
  const left = r2(Math.max(0, totalDue - paid));
  const tolerance = Math.min(PAID_TOLERANCE, totalDue * 0.01);
  return paid > 0 && left <= tolerance ? 0 : left;
}

/**
 * Every bill, oldest first, with what the app expected and what was paid.
 * The app's expected total for a bill is the previous bill plus every entry
 * in between. For the first known bill there is no previous figure, so it
 * assumes the earlier bill was paid off and compares that cycle's spending.
 */
export function billLines(bills: Bill[], entries: LedgerEntry[]): BillLine[] {
  const sorted = [...bills].sort((a, b) => t(a.statementDate) - t(b.statementDate));
  return sorted.map((b, i) => {
    const end = t(b.statementDate);
    const prev = sorted[i - 1];
    const next = sorted[i + 1];
    const start = prev ? t(prev.statementDate) : end - 31 * DAY;
    const cycle = entries.filter(e => t(e.date) > start && t(e.date) <= end);
    const appTotal = prev ? r2(prev.totalDue + sum(cycle, owedDelta)) : sum(cycle, spendDelta);
    const paid = sum(
      entries.filter(e => e.kind === "payment" && t(e.date) > end && (!next || t(e.date) <= t(next.statementDate))),
      e => e.amount,
    );
    return {
      statementDate: new Date(b.statementDate),
      dueDate: new Date(b.dueDate),
      totalDue: r2(b.totalDue),
      minimumDue: b.minimumDue ?? null,
      appTotal,
      difference: r2(b.totalDue - appTotal),
      paid,
      left: leftOn(b.totalDue, paid),
    };
  });
}

export type CardView = {
  status: "nobill" | "paid" | "due" | "overdue";
  /** What is owed on the card right now, bill plus everything since. */
  owingNow: number;
  bill: BillLine | null;
  /** On the latest bill. */
  leftToPay: number;
  paidSinceBill: number;
  /** Spending (not payments) since the latest bill, or since tracking began. */
  spentSinceBill: number;
  bills: BillLine[]; // newest first
};

/**
 * The card as of `asOf`. `opening` is what was owed when tracking began,
 * used only until the first bank bill arrives.
 */
export function cardView(
  entries: LedgerEntry[],
  bills: Bill[],
  asOf: Date,
  opening: { date: Date | string; amount: number } | null = null,
): CardView {
  const now = asOf.getTime();
  const known = bills.filter(b => t(b.statementDate) <= now);
  const lines = billLines(known, entries);
  const latest = lines[lines.length - 1] ?? null;

  if (!latest) {
    const from = opening ? t(opening.date) : -Infinity;
    const since = entries.filter(e => t(e.date) >= from && t(e.date) <= now);
    return {
      status: "nobill",
      owingNow: r2((opening?.amount ?? 0) + sum(since, owedDelta)),
      bill: null,
      leftToPay: 0,
      paidSinceBill: 0,
      spentSinceBill: sum(since, spendDelta),
      bills: [],
    };
  }

  const after = entries.filter(e => t(e.date) > latest.statementDate.getTime() && t(e.date) <= now);
  const today = Math.floor(now / DAY) * DAY;
  const status = latest.left === 0 ? "paid" : latest.dueDate.getTime() < today ? "overdue" : "due";
  return {
    status,
    owingNow: r2(latest.totalDue + sum(after, owedDelta)),
    bill: latest,
    leftToPay: latest.left,
    paidSinceBill: latest.paid,
    spentSinceBill: sum(after, spendDelta),
    bills: [...lines].reverse(),
  };
}

/** Card spending (not payments) per calendar month, keyed "YYYY-M" in India time. */
export function spendByMonth(entries: LedgerEntry[], monthKey: (d: Date) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) {
    const d = spendDelta(e);
    if (d === 0) continue;
    const k = monthKey(new Date(e.date));
    out.set(k, r2((out.get(k) ?? 0) + d));
  }
  return out;
}

/**
 * A payment that duplicates one already recorded: same card, amount within
 * Rs 1, dated within 3 days. Pay button and payment email both record
 * payments, so whichever comes second is dropped.
 */
export function findDuplicatePayment<T extends { date: Date | string; amount: number }>(
  existing: T[],
  candidate: { date: Date | string; amount: number },
): T | null {
  return existing.find(p => Math.abs(p.amount - candidate.amount) <= 1 && Math.abs(t(p.date) - t(candidate.date)) <= 3 * DAY) ?? null;
}
