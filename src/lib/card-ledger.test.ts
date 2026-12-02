import { describe, it, expect } from "vitest";
import { cardView, billLines, spendByMonth, findDuplicatePayment, entryKindOf, type LedgerEntry, type Bill } from "./card-ledger";

const charge = (date: string, amount: number): LedgerEntry => ({ date, amount, kind: "charge" });
const refund = (date: string, amount: number): LedgerEntry => ({ date, amount, kind: "refund" });
const pay = (date: string, amount: number): LedgerEntry => ({ date, amount, kind: "payment" });
const fee = (date: string, amount: number): LedgerEntry => ({ date, amount, kind: "fee" });
const bill = (date: string, totalDue: number, due: string): Bill => ({ statementDate: date, dueDate: due, totalDue });
const at = (d: string) => new Date(`${d}T06:00:00Z`);

describe("cardView: the normal month", () => {
  const entries = [charge("2026-10-20", 30000), charge("2026-11-10", 51229), charge("2026-11-20", 12400)];
  const bills = [bill("2026-11-15", 81229, "2026-12-05")];

  it("bill due, nothing paid", () => {
    const v = cardView(entries, bills, at("2026-11-25"));
    expect(v.status).toBe("due");
    expect(v.leftToPay).toBe(81229);
    expect(v.spentSinceBill).toBe(12400);
    expect(v.owingNow).toBe(93629);
  });

  it("paid in full", () => {
    const v = cardView([...entries, pay("2026-11-28", 81229)], bills, at("2026-11-29"));
    expect(v.status).toBe("paid");
    expect(v.leftToPay).toBe(0);
    expect(v.owingNow).toBe(12400);
  });

  it("partial payment", () => {
    const v = cardView([...entries, pay("2026-11-28", 50000)], bills, at("2026-11-29"));
    expect(v.status).toBe("due");
    expect(v.leftToPay).toBe(31229);
  });

  it("overdue after the due date", () => {
    expect(cardView(entries, bills, at("2026-12-06")).status).toBe("overdue");
  });

  it("overpayment leaves credit on the card", () => {
    const v = cardView([...entries, pay("2026-11-28", 100000)], bills, at("2026-11-29"));
    expect(v.status).toBe("paid");
    expect(v.owingNow).toBe(-6371);
  });
});

describe("cardView: tricky cases", () => {
  it("a payment on the statement day is already inside that bill", () => {
    // ICICI: paid 39,800 on 2 Nov; the 2 Nov bill of 49,202.95 already nets it.
    const bills = [bill("2026-10-02", 39225.97, "2026-10-20"), bill("2026-11-02", 49202.95, "2026-11-20")];
    const v = cardView([pay("2026-11-02", 39800), pay("2026-11-18", 49202.95)], bills, at("2026-11-25"));
    expect(v.status).toBe("paid");
  });

  it("a rounding shortfall after paying counts as paid", () => {
    const v = cardView([pay("2026-11-18", 10006.53)], [bill("2026-11-02", 10056, "2026-11-20")], at("2026-11-25"));
    expect(v.status).toBe("paid");
  });

  it("a small bill left unpaid is still due", () => {
    const v = cardView([], [bill("2026-11-02", 80, "2026-11-20")], at("2026-11-10"));
    expect(v.leftToPay).toBe(80);
  });

  it("a balance from before tracking is the bank's problem, not ours", () => {
    // Payment for an old bill the app never saw: the next bank bill re-anchors.
    const entries = [pay("2026-11-18", 49203), charge("2026-11-20", 5000)];
    const v = cardView(entries, [bill("2026-11-22", 5000, "2026-12-10")], at("2026-11-25"));
    expect(v.owingNow).toBe(5000);
    expect(v.leftToPay).toBe(5000);
  });

  it("errors never carry past the next bill", () => {
    // A missed fee in October makes October differ, but November is right again.
    const bills = [bill("2026-10-15", 20500, "2026-11-05"), bill("2026-11-15", 10000, "2026-12-05")];
    const entries = [charge("2026-10-01", 20000), pay("2026-10-30", 20500), charge("2026-11-01", 10000)];
    const lines = billLines(bills, entries);
    expect(lines[0].difference).toBe(500);
    expect(lines[1].difference).toBe(0);
    expect(cardView(entries, bills, at("2026-11-20")).owingNow).toBe(10000);
  });

  it("a refund in a later month reduces what is owed and that month's spending", () => {
    const entries = [charge("2026-10-10", 3000), refund("2026-11-20", 3000)];
    const v = cardView(entries, [bill("2026-11-15", 3000, "2026-12-05")], at("2026-11-25"));
    expect(v.owingNow).toBe(0);
    expect(v.leftToPay).toBe(3000); // the bank still wants the bill paid
    const months = spendByMonth(entries, d => `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`);
    expect(months.get("2026-10")).toBe(3000);
    expect(months.get("2026-11")).toBe(-3000);
  });

  it("bank charges explain a difference", () => {
    const bills = [bill("2026-10-15", 1000, "2026-11-05"), bill("2026-11-15", 2236, "2026-12-05")];
    const entries = [charge("2026-10-05", 1000), pay("2026-10-30", 1000), charge("2026-11-05", 2000), fee("2026-11-14", 236)];
    expect(billLines(bills, entries)[1].difference).toBe(0);
  });

  it("no bill yet: owing comes from the opening balance and spending", () => {
    const v = cardView([charge("2026-11-05", 2000)], [], at("2026-11-10"), { date: "2026-11-01", amount: 15000 });
    expect(v.status).toBe("nobill");
    expect(v.owingNow).toBe(17000);
  });

  it("payments never count as spending", () => {
    const m = spendByMonth([charge("2026-11-05", 500), pay("2026-11-06", 500)], d => `${d.getUTCMonth() + 1}`);
    expect(m.get("11")).toBe(500);
  });
});

describe("findDuplicatePayment", () => {
  const existing = [{ date: "2026-11-18", amount: 49202.95 }];
  it("same amount within 3 days is a duplicate", () => {
    expect(findDuplicatePayment(existing, { date: "2026-11-19", amount: 49203 })).not.toBeNull();
  });
  it("different amount is not", () => {
    expect(findDuplicatePayment(existing, { date: "2026-11-19", amount: 9203 })).toBeNull();
  });
  it("same amount a month later is not", () => {
    expect(findDuplicatePayment(existing, { date: "2026-12-18", amount: 49202.95 })).toBeNull();
  });
});

describe("entryKindOf", () => {
  it("maps stored rows", () => {
    expect(entryKindOf({ isCredit: true, isCardRepayment: true })).toBe("payment");
    expect(entryKindOf({ isCredit: true, isCardRepayment: false })).toBe("refund");
    expect(entryKindOf({ isCredit: false, isCardRepayment: false })).toBe("charge");
    expect(entryKindOf({ isCredit: false, isCardRepayment: false, cardEntryKind: "fee" })).toBe("fee");
  });
});
