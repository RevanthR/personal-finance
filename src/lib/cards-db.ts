import { db } from "@/lib/db";
import { monthYearOf } from "@/lib/utils";
import { currentCycleOpen } from "@/lib/cards";
import {
  cardView, entryKindOf, spendByMonth, findDuplicatePayment,
  type CardView, type LedgerEntry, type Bill, type BillLine, type EntryKind,
} from "@/lib/card-ledger";

// Database side of the card passbook (rules in src/lib/card-ledger.ts).
// Entries are AdHocItem rows tagged with ccTemplateId; bills are
// CardStatement rows holding the bank's figure. Nothing per card is stored
// beyond those: every screen derives its numbers here.

// Entries older than this can't affect any figure on screen. 14 months
// covers a year of bill history.
const ENTRY_WINDOW_MONTHS = 14;
const r2 = (n: number) => Math.round(n * 100) / 100;

export type CardEntryRow = { id: string; date: Date; amount: number; kind: EntryKind; name: string; isCredit: boolean; isCardRepayment: boolean };

/** The status shape the dashboard and reminders read, filled from the passbook view. */
export type CardStatusResult = {
  status: "unconfigured" | "open" | "awaiting" | "confirmed" | "paid" | "pastdue";
  /** Left to pay on the latest bank bill. */
  statementBalance: number;
  /** The latest bank bill's total due. */
  statementGross: number;
  statementConfirmed: boolean;
  /** What the app's entries say the latest bill should be. */
  statementEstimated: number;
  /** Spending since the latest bill. */
  unbilledSpends: number;
  /** Always 0: an overdue bill's amount is in statementBalance (status "pastdue"). */
  pastDue: number;
  /** Owed on the card right now. */
  currentBalance: number;
  availableCredit: number | null;
  utilisation: number | null;
  cycleOpenDate: Date | null;
  lastStatementDate: Date | null;
  paymentDueDate: Date | null;
  reconciliation: { logged: number; statement: number; delta: number } | null;
  unpaidStatements: { statementDate: Date; dueDate: Date; outstanding: number; confirmed: boolean }[];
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
  /** Set when this card's entries count toward another card's bill. */
  billedWith: { cardId: string; name: string } | null;
  view: CardView;
  status: CardStatusResult;
  /** Newest first. Includes linked cards' entries for a parent card. */
  entries: CardEntryRow[];
};

function toStatus(v: CardView, limit: number | null, linked: boolean): CardStatusResult {
  const status: CardStatusResult["status"] = linked ? "open"
    : v.status === "nobill" ? "open"
    : v.status === "paid" ? "paid"
    : v.status === "overdue" ? "pastdue" : "confirmed";
  const owing = v.owingNow;
  return {
    status,
    statementBalance: v.leftToPay,
    statementGross: v.bill?.totalDue ?? 0,
    statementConfirmed: !!v.bill,
    statementEstimated: v.bill?.appTotal ?? 0,
    unbilledSpends: v.spentSinceBill,
    pastDue: 0,
    currentBalance: owing,
    availableCredit: limit != null ? Math.max(0, r2(limit - owing)) : null,
    utilisation: limit ? Math.max(0, owing) / limit : null,
    cycleOpenDate: v.bill?.statementDate ?? null,
    lastStatementDate: v.bill?.statementDate ?? null,
    paymentDueDate: v.bill?.dueDate ?? null,
    reconciliation: v.bill && Math.abs(v.bill.difference) >= 1
      ? { logged: v.bill.appTotal, statement: v.bill.totalDue, delta: v.bill.difference }
      : null,
    unpaidStatements: v.bill && v.leftToPay > 0
      ? [{ statementDate: v.bill.statementDate, dueDate: v.bill.dueDate, outstanding: v.leftToPay, confirmed: true }]
      : [],
  };
}

async function loadCards(userId: string, asOf: Date, from?: Date) {
  const cards = await db.creditCard.findMany({
    where: { userId },
    include: {
      template: { select: { id: true, name: true, isActive: true, statementDay: true, dueDateDay: true, creditLimit: true } },
      statements: { where: { confirmedAt: { not: null }, statementBalance: { not: null } }, orderBy: { statementDate: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });
  const since = new Date(asOf);
  since.setUTCMonth(since.getUTCMonth() - ENTRY_WINDOW_MONTHS);
  if (from && from < since) since.setTime(from.getTime());
  const rows = cards.length === 0 ? [] : await db.adHocItem.findMany({
    where: { type: "EXPENSE", ccTemplateId: { in: cards.map(c => c.templateId) }, date: { gte: since }, month: { userId } },
    select: { id: true, ccTemplateId: true, date: true, amount: true, isCredit: true, isCardRepayment: true, cardEntryKind: true, name: true },
    orderBy: { date: "desc" },
  });
  const entriesByTemplate = new Map<string, CardEntryRow[]>();
  for (const r of rows) {
    const list = entriesByTemplate.get(r.ccTemplateId!) ?? [];
    list.push({ id: r.id, date: r.date, amount: r.amount, kind: entryKindOf(r), name: r.name, isCredit: r.isCredit, isCardRepayment: r.isCardRepayment });
    entriesByTemplate.set(r.ccTemplateId!, list);
  }
  return { cards, entriesByTemplate };
}

const toLedger = (e: CardEntryRow): LedgerEntry => ({ id: e.id, date: e.date, amount: e.amount, kind: e.kind, credit: e.isCredit });
const toBill = (s: { statementDate: Date; paymentDueDate: Date; statementBalance: number | null; minimumDue: number | null }): Bill =>
  ({ statementDate: s.statementDate, dueDate: s.paymentDueDate, totalDue: s.statementBalance ?? 0, minimumDue: s.minimumDue });

/** Every card for a user with its passbook view. */
export async function getCardsOverview(userId: string, asOf: Date = new Date()): Promise<CardOverview[]> {
  const { cards, entriesByTemplate } = await loadCards(userId, asOf);
  const byId = new Map(cards.map(c => [c.id, c]));
  return cards.map(c => {
    const parent = c.billedWithCardId ? byId.get(c.billedWithCardId) ?? null : null;
    // A parent card's bill covers its own entries plus every linked card's.
    const children = cards.filter(k => k.billedWithCardId === c.id);
    const entries = [c, ...children]
      .flatMap(k => entriesByTemplate.get(k.templateId) ?? [])
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    const opening = c.openingBalance != null ? { date: c.openingDate ?? new Date(0), amount: c.openingBalance } : null;
    const view = cardView(entries.map(toLedger), parent ? [] : c.statements.map(toBill), asOf, opening);
    const t = c.template;
    return {
      cardId: c.id,
      templateId: c.templateId,
      name: t.name,
      bank: c.bank,
      network: c.network,
      last4: c.last4,
      statementDay: t.statementDay,
      dueDateDay: t.dueDateDay,
      creditLimit: t.creditLimit,
      isActive: t.isActive,
      billedWith: parent ? { cardId: parent.id, name: parent.template.name } : null,
      view,
      status: toStatus(view, t.creditLimit, !!parent),
      entries,
    };
  });
}

export type CardBillBasis = "actual" | "projected";
export type CardBillLine = { templateId: string; name: string; amount: number; paid: number; cashback: number; unbilled: number; basis: CardBillBasis };
export type MonthlyCardBills = {
  /** Card SPENDING swiped in this month (charges, fees, adjustments, net of refunds and cashback). */
  total: number;
  /** Payments made to cards in this month (cash out, not spending). */
  paid: number;
  /** Kept for callers; always 0 (cashback is netted into total). */
  cashback: number;
  /** Kept for callers; always 0. */
  unbilled: number;
  byCard: CardBillLine[];
};

export const EMPTY_CARD_BILLS: MonthlyCardBills = { total: 0, paid: 0, cashback: 0, unbilled: 0, byCard: [] };

const key = (m: number, y: number) => `${y}-${m}`;
const monthKey = (d: Date) => { const { month, year } = monthYearOf(d); return key(month, year); };

/**
 * Card spending per calendar month, counted in the month it was swiped.
 * Months after the current one are projected as each card's average over
 * the last three full months.
 */
export async function getCardBillsByMonth(
  userId: string,
  months: { month: number; year: number }[],
  asOf: Date = new Date(),
): Promise<Map<string, MonthlyCardBills>> {
  const out = new Map<string, MonthlyCardBills>();
  if (months.length === 0) return out;
  const earliest = months.reduce((min, m) => Math.min(min, Date.UTC(m.year, m.month - 1, 1)), asOf.getTime());
  const { cards, entriesByTemplate } = await loadCards(userId, asOf, new Date(earliest - 31 * 86_400_000));
  const now = monthYearOf(asOf);
  const nowIndex = now.year * 12 + now.month;
  const lastFull = [1, 2, 3].map(k => { const i = nowIndex - k; return key(((i - 1) % 12) + 1, Math.floor((i - 1) / 12)); });

  const perCard = cards.filter(c => c.template.isActive).map(c => {
    const entries = (entriesByTemplate.get(c.templateId) ?? []).map(toLedger);
    const spend = spendByMonth(entries, monthKey);
    const paid = new Map<string, number>();
    for (const e of entries) if (e.kind === "payment") { const k = monthKey(new Date(e.date)); paid.set(k, r2((paid.get(k) ?? 0) + e.amount)); }
    const avg = r2(lastFull.reduce((s, k) => s + Math.max(0, spend.get(k) ?? 0), 0) / 3);
    return { c, spend, paid, avg };
  });

  for (const { month, year } of months) {
    const k = key(month, year);
    const future = year * 12 + month > nowIndex;
    const byCard: CardBillLine[] = [];
    for (const { c, spend, paid, avg } of perCard) {
      const amount = future ? avg : (spend.get(k) ?? 0);
      const p = future ? 0 : (paid.get(k) ?? 0);
      if (amount === 0 && p === 0) continue;
      byCard.push({ templateId: c.templateId, name: c.template.name, amount, paid: p, cashback: 0, unbilled: 0, basis: future ? "projected" : "actual" });
    }
    byCard.sort((a, b) => b.amount - a.amount);
    out.set(k, {
      total: r2(byCard.reduce((s, l) => s + l.amount, 0)),
      paid: r2(byCard.reduce((s, l) => s + l.paid, 0)),
      cashback: 0, unbilled: 0, byCard,
    });
  }
  return out;
}

/** Card spending for a month as projection lines (payments are never spending). */
export function projectedCardTotal(bills: MonthlyCardBills): { total: number; byCard: { templateId: string; name: string; amount: number }[] } {
  const byCard = bills.byCard
    .map(c => ({ templateId: c.templateId, name: c.name, amount: r2(Math.max(0, c.amount)) }))
    .filter(c => c.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  return { total: r2(byCard.reduce((s, c) => s + c.amount, 0)), byCard };
}

export type CardPayment = { kind: "full" } | { kind: "amount"; amount: number; date?: Date } | { kind: "undo" };
export const PAY_BUTTON_NOTE = "Recorded with Pay";

/**
 * Record a card bill payment as a payment entry dated today (the same kind
 * of entry a payment email creates, and the cash outflow for that day).
 * `full` pays what is left on the latest bill. `undo` removes the most
 * recent Pay-button payment. A payment matching one already recorded
 * (Gmail got there first) is not added twice.
 */
export async function recordCardPayment(userId: string, cardId: string, payment: CardPayment): Promise<{ ok: true; stillOwed: number } | { ok: false; error: string }> {
  const overview = (await getCardsOverview(userId)).find(c => c.cardId === cardId);
  if (!overview) return { ok: false, error: "Card not found" };
  const target = overview.billedWith ? (await getCardsOverview(userId)).find(c => c.cardId === overview.billedWith!.cardId)! : overview;

  if (payment.kind === "undo") {
    const last = await db.adHocItem.findFirst({
      where: { ccTemplateId: target.templateId, isCardRepayment: true, notes: PAY_BUTTON_NOTE, month: { userId } },
      orderBy: { createdAt: "desc" },
    });
    if (last) await db.adHocItem.delete({ where: { id: last.id } });
  } else {
    const amount = r2(payment.kind === "full" ? target.view.leftToPay : payment.amount);
    if (amount <= 0) return { ok: false, error: "Nothing left to pay on this bill" };
    // Dated the day it was paid: today for the Pay button, the email's date
    // for a payment matched in Sync.
    const paidOn = payment.kind === "amount" && payment.date ? payment.date : new Date();
    const today = new Date(`${paidOn.toISOString().slice(0, 10)}T00:00:00Z`);
    const existing = target.entries.filter(e => e.kind === "payment");
    if (!findDuplicatePayment(existing, { date: today, amount })) {
      const { month, year } = monthYearOf(today);
      const monthRow = await db.month.findFirst({ where: { userId, month, year }, select: { id: true } });
      if (!monthRow) return { ok: false, error: `Open ${month}/${year} in the app first` };
      await db.adHocItem.create({ data: {
        monthId: monthRow.id, name: `${target.name} bill payment`, amount, type: "EXPENSE", category: null,
        ccTemplateId: target.templateId, isCredit: true, isCardRepayment: true, date: today, notes: PAY_BUTTON_NOTE,
      } });
    }
  }
  const after = (await getCardsOverview(userId)).find(c => c.cardId === target.cardId);
  return { ok: true, stillOwed: after?.view.leftToPay ?? 0 };
}

/**
 * Save a bank bill: from a statement email, or typed in when the bank's
 * email has no amount. The statement date is the one the email states,
 * else the card's usual statement day before the email, else the day
 * before the email. Also learns the card's statement and due day.
 */
export async function saveBill(
  card: { id: string; userId: string; templateId: string; statementDay: number | null },
  bill: { totalDue: number; dueDate: string | null; minimumDue?: number | null; statementDate?: string | null },
  receivedAt: Date,
  via: "gmail" | "manual",
): Promise<void> {
  const statementDate = bill.statementDate
    ? new Date(`${bill.statementDate}T00:00:00Z`)
    : card.statementDay != null
      ? currentCycleOpen(card.statementDay, receivedAt)
      : new Date(`${new Date(receivedAt.getTime() - 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`);
  const dueDate = bill.dueDate
    ? new Date(`${bill.dueDate}T00:00:00Z`)
    : new Date(statementDate.getTime() + 18 * 86_400_000);
  await db.$transaction(async tx => {
    await tx.cardStatement.upsert({
      where: { cardId_statementDate: { cardId: card.id, statementDate } },
      create: {
        cardId: card.id, userId: card.userId, statementDate, cycleStart: statementDate, paymentDueDate: dueDate,
        statementBalance: bill.totalDue, minimumDue: bill.minimumDue ?? null, confirmedAt: new Date(), confirmedVia: via,
      },
      update: { paymentDueDate: dueDate, statementBalance: bill.totalDue, minimumDue: bill.minimumDue ?? null, confirmedAt: new Date(), confirmedVia: via },
    });
    await tx.lineItemTemplate.update({
      where: { id: card.templateId },
      data: { statementDay: statementDate.getUTCDate(), dueDateDay: dueDate.getUTCDate() },
    });
  });
}

export type { BillLine };
