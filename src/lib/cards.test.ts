import { describe, it, expect } from "vitest";
import {
  statementDateFor,
  currentCycleOpen,
  nextCycleClose,
  dueDateFor,
  cardStatus,
  cardBillForMonth,
  statementDueInMonth,
  type CardCharge,
  type CardStatementRow,
} from "./cards";

const iso = (d: Date) => d.toISOString().slice(0, 10);

describe("cycle date math", () => {
  it("clamps a statement day past the end of the month", () => {
    expect(iso(statementDateFor(2026, 1, 31))).toBe("2026-02-28"); // Feb
    expect(iso(statementDateFor(2026, 3, 31))).toBe("2026-04-30"); // Apr
    expect(iso(statementDateFor(2026, 0, 15))).toBe("2026-01-15");
  });

  it("currentCycleOpen is this month's statement date once it has passed, else last month's", () => {
    expect(iso(currentCycleOpen(2, new Date("2026-09-05")))).toBe("2026-09-02");
    expect(iso(currentCycleOpen(2, new Date("2026-09-01")))).toBe("2026-08-02");
    expect(iso(currentCycleOpen(2, new Date("2026-09-02")))).toBe("2026-09-02"); // day-of counts
  });

  it("nextCycleClose is one month after the open date", () => {
    expect(iso(nextCycleClose(2, new Date("2026-09-05")))).toBe("2026-10-02");
    expect(iso(nextCycleClose(2, new Date("2026-09-01")))).toBe("2026-09-02");
  });

  it("dueDateFor wraps to next month when the due day is earlier than the statement day", () => {
    // cuts 25th, due 5th -> due next month's 5th
    expect(iso(dueDateFor(new Date("2026-09-25"), 25, 5))).toBe("2026-10-05");
    // cuts 2nd, due 20th -> same month
    expect(iso(dueDateFor(new Date("2026-09-02"), 2, 20))).toBe("2026-09-20");
  });
});

// ── cardStatus ──────────────────────────────────────────────────────────────

const charge = (date: string, amount: number, isCredit = false): CardCharge => ({ date, amount, isCredit });

function row(overrides: Partial<CardStatementRow> & { statementDate: string }): CardStatementRow {
  return {
    paymentDueDate: overrides.statementDate,
    statementBalance: null,
    confirmedAt: null,
    paidAmount: 0,
    paidInFull: false,
    paidAt: null,
    cashback: 0,
    ...overrides,
  };
}

describe("cardStatus", () => {
  const card = { statementDay: 2, dueDateDay: 20, creditLimit: 410000 };

  it("a brand-new card with only open-cycle spend is 'open', nothing due", () => {
    const r = cardStatus(card, [], [charge("2026-09-04", 1200)], new Date("2026-09-06"));
    expect(r.status).toBe("open");
    expect(r.unbilledSpends).toBe(1200);
    expect(r.statementBalance).toBe(0);
    expect(r.currentBalance).toBe(1200);
  });

  it("Amazon Pay: statement cut, not yet confirmed -> 'awaiting', estimated from charges", () => {
    const charges = [
      charge("2026-08-13", 2399),
      charge("2026-08-23", 1022),
      charge("2026-08-28", 550),
      charge("2026-08-28", 420),
    ];
    const r = cardStatus(card, [], charges, new Date("2026-09-03"));
    expect(r.status).toBe("awaiting");
    expect(r.statementConfirmed).toBe(false);
    expect(r.statementBalance).toBe(4391); // 2399+1022+550+420
    expect(r.statementEstimated).toBe(4391);
    expect(r.unbilledSpends).toBe(0); // nothing dated on/after Sep 2
    expect(iso(r.lastStatementDate!)).toBe("2026-09-02");
    expect(iso(r.paymentDueDate!)).toBe("2026-09-20");
  });

  it("once confirmed, the bank figure wins over the charge sum", () => {
    const charges = [
      charge("2026-08-13", 2399), charge("2026-08-23", 1022),
      charge("2026-08-28", 550), charge("2026-08-28", 420),
    ];
    const statements = [row({ statementDate: "2026-09-02", paymentDueDate: "2026-09-20", statementBalance: 4050, confirmedAt: "2026-09-03" })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-05"));
    expect(r.status).toBe("confirmed");
    expect(r.statementConfirmed).toBe(true);
    expect(r.statementBalance).toBe(4050);       // bank
    expect(r.statementEstimated).toBe(4391);     // charges, kept for reconciliation
    expect(r.reconciliation).toEqual({ logged: 4391, statement: 4050, delta: -341 });
  });

  it("no reconciliation while a statement is only estimated", () => {
    const r = cardStatus(card, [], [charge("2026-08-13", 2399)], new Date("2026-09-03"));
    expect(r.reconciliation).toBeNull();
  });

  it("reconciliation flags a statement higher than the logged charges (fees, EMI, GST)", () => {
    const charges = [charge("2026-08-10", 60000)];
    const statements = [row({ statementDate: "2026-09-02", statementBalance: 63000, confirmedAt: "2026-09-03" })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-05"));
    expect(r.reconciliation).toEqual({ logged: 60000, statement: 63000, delta: 3000 });
  });

  it("nets payment and cashback out of the statement balance", () => {
    const charges = [charge("2026-08-10", 5000)];
    const statements = [row({ statementDate: "2026-09-02", statementBalance: 5000, confirmedAt: "2026-09-03", paidAmount: 2000, cashback: 300 })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-05"));
    expect(r.statementBalance).toBe(2700); // 5000 - 2000 - 300
    expect(r.status).toBe("confirmed");
  });

  it("paidInFull -> 'paid', current balance is just this cycle's unbilled spend", () => {
    const charges = [charge("2026-08-10", 5000), charge("2026-09-06", 800)];
    const statements = [row({ statementDate: "2026-09-02", statementBalance: 5000, confirmedAt: "2026-09-03", paidAmount: 5000, paidInFull: true })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-08"));
    expect(r.status).toBe("paid");
    expect(r.statementBalance).toBe(0);
    expect(r.unbilledSpends).toBe(800);
    expect(r.currentBalance).toBe(800);
  });

  it("an earlier statement past its due date and unpaid -> 'pastdue', added to current balance", () => {
    const charges = [charge("2026-07-10", 3000), charge("2026-08-15", 4000)];
    const statements = [
      row({ statementDate: "2026-08-02", paymentDueDate: "2026-08-20", statementBalance: 3000, confirmedAt: "2026-08-03", paidAmount: 1000 }),
    ];
    const r = cardStatus(card, statements, charges, new Date("2026-09-05"));
    expect(r.pastDue).toBe(2000); // 3000 - 1000, due date 20 Aug is past
    expect(r.status).toBe("pastdue");
    expect(r.currentBalance).toBe(r.statementBalance + r.unbilledSpends + 2000);
  });

  it("credit-note charges reduce the estimate", () => {
    const charges = [charge("2026-08-10", 5000), charge("2026-08-15", 1000, true)];
    const r = cardStatus(card, [], charges, new Date("2026-09-03"));
    expect(r.statementEstimated).toBe(4000);
  });

  it("utilisation and available credit come off current balance and the limit", () => {
    const charges = [charge("2026-08-10", 100000), charge("2026-09-06", 5000)];
    const statements = [row({ statementDate: "2026-09-02", statementBalance: 100000, confirmedAt: "2026-09-03" })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-08"));
    expect(r.currentBalance).toBe(105000);
    expect(r.availableCredit).toBe(305000);
    expect(r.utilisation).toBeCloseTo(105000 / 410000, 5);
  });

  it("a card with no statement day is 'unconfigured' and shows all spend as unbilled", () => {
    const r = cardStatus({ statementDay: null, dueDateDay: null, creditLimit: 100000 }, [], [charge("2026-08-01", 1200), charge("2026-09-01", 800)], new Date("2026-09-10"));
    expect(r.status).toBe("unconfigured");
    expect(r.unbilledSpends).toBe(2000);
    expect(r.utilisation).toBeCloseTo(0.02, 5);
  });

  it("statement day 1: the cycle is exactly the calendar month", () => {
    const axis = { statementDay: 1, dueDateDay: 21, creditLimit: 170000 };
    const charges = [charge("2026-08-10", 60000), charge("2026-08-31", 3931), charge("2026-09-01", 245)];
    const r = cardStatus(axis, [], charges, new Date("2026-09-05"));
    expect(r.statementEstimated).toBe(63931); // all of August
    expect(r.unbilledSpends).toBe(245);       // 1 Sep onward
    expect(iso(r.paymentDueDate!)).toBe("2026-09-21");
  });
});

describe("statementDueInMonth", () => {
  it("due day after statement day: statement cut that same month", () => {
    // cuts 2nd, due 20th → Oct bill is the 2 Oct statement
    const r = statementDueInMonth(2, 20, 10, 2026);
    expect(iso(r.statementDate)).toBe("2026-10-02");
    expect(iso(r.dueDate)).toBe("2026-10-20");
  });
  it("due day before statement day: previous month's statement is due this month", () => {
    // cuts 25th, due 5th → Oct bill is the 25 Sep statement
    const r = statementDueInMonth(25, 5, 10, 2026);
    expect(iso(r.statementDate)).toBe("2026-09-25");
    expect(iso(r.dueDate)).toBe("2026-10-05");
  });
  it("statement day 1: the bill due in month M is M-1's full calendar month", () => {
    const r = statementDueInMonth(1, 21, 10, 2026);
    expect(iso(r.statementDate)).toBe("2026-10-01");
    expect(iso(r.cycleStart)).toBe("2026-09-01");
    expect(iso(r.dueDate)).toBe("2026-10-21");
  });
});

describe("cardBillForMonth", () => {
  const axis = { statementDay: 1, dueDateDay: 21, creditLimit: 170000 };

  it("confirmed statement wins, net of payment and cashback", () => {
    // statementDay 1: the September bill is the 1 Sep statement (covers August)
    const statements = [row({ statementDate: "2026-09-01", statementBalance: 50000, confirmedAt: "2026-09-02", paidAmount: 10000, cashback: 500 })];
    const r = cardBillForMonth(axis, statements, [], 9, 2026, new Date("2026-09-05"));
    expect(r.basis).toBe("confirmed");
    expect(r.gross).toBe(50000);
    expect(r.paid).toBe(10000);
    expect(r.cashback).toBe(500);
    expect(r.amount).toBe(39500); // gross - paid - cashback
  });

  it("closed but unconfirmed cycle → charge-sum estimate", () => {
    // September bill = the 1 Sep statement, cycle [1 Aug, 1 Sep)
    const charges = [charge("2026-08-10", 60000), charge("2026-08-31", 3931), charge("2026-09-02", 245)];
    const r = cardBillForMonth(axis, [], charges, 9, 2026, new Date("2026-09-05"));
    expect(r.basis).toBe("estimated");
    expect(r.amount).toBe(63931); // Aug only, Sep 2 charge is next cycle
  });

  it("open cycle → bill is 0, spend so far reported as unbilled", () => {
    const charges = [
      charge("2026-06-10", 62000), charge("2026-07-10", 64000), charge("2026-08-10", 63000),
      charge("2026-09-03", 1200),
    ];
    const r = cardBillForMonth(axis, [], charges, 10, 2026, new Date("2026-09-15"));
    expect(r.basis).toBe("open");
    expect(r.amount).toBe(0);       // nothing is billed until the cycle closes
    expect(r.unbilled).toBe(1200);  // what's been charged into the open Sep cycle
  });

  it("cycle that hasn't started yet → 0", () => {
    const charges = [charge("2026-08-10", 63000), charge("2026-09-10", 40000)];
    const r = cardBillForMonth(axis, [], charges, 11, 2026, new Date("2026-09-15"));
    expect(r.basis).toBe("open");
    expect(r.amount).toBe(0);
    expect(r.unbilled).toBe(0);
  });

  it("statement due this month that hasn't cut yet → 0 bill, spend is unbilled", () => {
    // Card cuts the 15th, due the 28th. On the 9th the Sep 15 statement
    // (September's bill) hasn't closed — its spend is unbilled, not pending.
    const indus = { statementDay: 15, dueDateDay: 28, creditLimit: null };
    const charges = [charge("2026-08-20", 19745), charge("2026-08-10", 40000)];
    const r = cardBillForMonth(indus, [], charges, 9, 2026, new Date("2026-09-09"));
    expect(r.basis).toBe("open");
    expect(r.amount).toBe(0);
    expect(r.unbilled).toBe(19745); // Aug 15 -> Sep 9 spend
  });

  it("open-cycle unbilled tracks up as charges land", () => {
    const charges = [charge("2026-09-05", 12000), charge("2026-09-18", 8000)];
    const r = cardBillForMonth(axis, [], charges, 10, 2026, new Date("2026-09-20"));
    expect(r.amount).toBe(0);
    expect(r.unbilled).toBe(20000);
  });

  it("no statement day → nothing", () => {
    const r = cardBillForMonth({ statementDay: null, dueDateDay: null, creditLimit: null }, [], [charge("2026-08-01", 5000)], 9, 2026);
    expect(r).toMatchObject({ amount: 0, basis: "none" });
  });
});

// ── Payments: repayments, partial payments, confirm after pay ───────────────

describe("card repayments and payments", () => {
  const card = { statementDay: 2, dueDateDay: 20, creditLimit: 100000 };
  const repay = (date: string, amount: number): CardCharge => ({ date, amount, isCredit: true, isCardRepayment: true });

  it("a repayment after the cut pays that statement, it does not reduce this cycle's spend", () => {
    const charges = [charge("2026-08-10", 5000), charge("2026-09-04", 800), repay("2026-09-06", 5000)];
    const r = cardStatus(card, [], charges, new Date("2026-09-08"));
    expect(r.statementBalance).toBe(0);
    expect(r.status).toBe("paid");
    expect(r.unbilledSpends).toBe(800);
    expect(r.currentBalance).toBe(800);
  });

  it("a partial repayment leaves the remainder owed", () => {
    const charges = [charge("2026-08-10", 5000), repay("2026-09-06", 2000)];
    const r = cardStatus(card, [], charges, new Date("2026-09-08"));
    expect(r.statementBalance).toBe(3000);
    expect(r.status).toBe("awaiting");
  });

  it("an overpayment pays a past-due statement first, then becomes credit", () => {
    const charges = [charge("2026-07-10", 3000), charge("2026-08-10", 4000), charge("2026-09-04", 1000), repay("2026-09-06", 8000)];
    const statements = [row({ statementDate: "2026-08-02", paymentDueDate: "2026-08-20", statementBalance: 3000, confirmedAt: "2026-08-03" })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-08"));
    expect(r.pastDue).toBe(0);
    expect(r.statementBalance).toBe(0);
    expect(r.unbilledSpends).toBe(0); // 1000 spend, 1000 credit left over
  });

  it("paying an estimate in full, then confirming a higher bank figure, shows the remainder", () => {
    const charges = [charge("2026-08-10", 5000)];
    const statements = [row({ statementDate: "2026-09-02", statementBalance: 5600, confirmedAt: "2026-09-05", paidAmount: 5000, paidInFull: true })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-08"));
    expect(r.statementBalance).toBe(600);
    expect(r.status).toBe("confirmed");
  });

  it("a past-due statement shows in unpaidStatements so it can be paid", () => {
    const charges = [charge("2026-07-10", 3000), charge("2026-08-10", 4000)];
    const statements = [row({ statementDate: "2026-08-02", paymentDueDate: "2026-08-20", statementBalance: 3000, confirmedAt: "2026-08-03" })];
    const r = cardStatus(card, statements, charges, new Date("2026-09-08"));
    expect(r.unpaidStatements.map(s => s.outstanding)).toEqual([3000, 4000]);
  });

  it("cardBillForMonth nets repayments out of that month's bill", () => {
    const charges = [charge("2026-08-10", 5000), repay("2026-09-06", 2000)];
    const r = cardBillForMonth(card, [], charges, 9, 2026, new Date("2026-09-08"));
    expect(r.gross).toBe(5000);
    expect(r.paid).toBe(2000);
    expect(r.amount).toBe(3000);
  });
});

// Rules added after real Nov 2026 data went wrong (see cardLedger comment).
describe("repayments against bank-confirmed bills", () => {
  const card = { statementDay: 15, dueDateDay: 5, creditLimit: null };
  const charge = (date: string, amount: number): CardCharge => ({ date, amount });
  const repay = (date: string, amount: number): CardCharge => ({ date, amount, isCredit: true, isCardRepayment: true });

  it("old leftover credit does not reduce a later confirmed bill", () => {
    const statements = [
      row({ statementDate: "2026-07-15", statementBalance: 20000, confirmedAt: "2026-07-16", paidAmount: 20000 }),
      row({ statementDate: "2026-08-15", statementBalance: 40000, confirmedAt: "2026-08-16", paidAmount: 40000 }),
      row({ statementDate: "2026-11-15", paymentDueDate: "2026-12-05", statementBalance: 81229, confirmedAt: "2026-11-18" }),
    ];
    // Recorded with Pay and again as a Gmail repayment: the duplicate is leftover.
    const s = cardStatus(card, statements, [repay("2026-08-12", 23654)], new Date("2026-12-01T06:00:00Z"));
    expect(s.statementBalance).toBe(81229);
  });

  it("a payment on the statement day pays the previous bill", () => {
    const c2 = { statementDay: 2, dueDateDay: 20, creditLimit: null };
    const statements = [
      row({ statementDate: "2026-10-02", statementBalance: 39226, confirmedAt: "2026-10-03" }),
      row({ statementDate: "2026-11-02", statementBalance: 49203, confirmedAt: "2026-11-03" }),
    ];
    const s = cardStatus(c2, statements, [repay("2026-11-02", 39800)], new Date("2026-11-10T06:00:00Z"));
    expect(s.pastDue).toBe(0);
    expect(s.statementBalance).toBe(49203);
  });

  it("a payment short of the bill by rounding counts as paid", () => {
    const statements = [row({ statementDate: "2026-11-15", statementBalance: 10056, confirmedAt: "2026-11-16" })];
    const s = cardStatus(card, statements, [charge("2026-11-01", 10000), repay("2026-11-20", 10006.53)], new Date("2026-12-01T06:00:00Z"));
    expect(s.statementBalance).toBe(0);
    expect(s.status).toBe("paid");
  });

  it("an unpaid small bill is still owed", () => {
    const statements = [row({ statementDate: "2026-11-15", statementBalance: 80, confirmedAt: "2026-11-16" })];
    const s = cardStatus(card, statements, [charge("2026-11-01", 80)], new Date("2026-12-01T06:00:00Z"));
    expect(s.statementBalance).toBe(80);
  });
});
