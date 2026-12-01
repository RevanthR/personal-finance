import { describe, it, expect } from "vitest";
import { looksLikeOwnTransfer, importHint } from "./hints";
import { findParsedTransactionDuplicates } from "./dedupe";

const me = "Revanth Rallabandi";

describe("looksLikeOwnTransfer", () => {
  it("full name in bank order", () => expect(looksLikeOwnTransfer("RALLABANDI M REVANTH KUMAR", me)).toBe(true));
  it("truncated first name", () => expect(looksLikeOwnTransfer("Mr. RALLABANDI M REV", me)).toBe(true));
  it("first name only is not enough", () => expect(looksLikeOwnTransfer("Revanth Kumar", me)).toBe(false));
  it("other people", () => expect(looksLikeOwnTransfer("Bhargav Kilambi", me)).toBe(false));
});

describe("importHint", () => {
  it("salary credit", () => expect(importHint({ merchant: "HASHEDIN TECH PL-PAYROLL TRA", transactionType: "CREDIT", rawSnippet: null }, me)).toBe("salary"));
  it("payroll debit is not salary", () => expect(importHint({ merchant: "PAYROLL", transactionType: "DEBIT", rawSnippet: null }, me)).toBe(null));
});

describe("findParsedTransactionDuplicates", () => {
  const base = { amount: 2959, bank: "ICICI Bank", createdAt: new Date("2026-11-27T10:00:00Z") };
  it("matches a receipt to the card alert for the same purchase", () => {
    const r = findParsedTransactionDuplicates([
      { ...base, id: "card", date: new Date("2026-11-27T00:00:00Z"), last4: "5018", merchant: "URBAN CO" },
      { ...base, id: "receipt", date: new Date("2026-11-27T09:00:00Z"), last4: null, merchant: "Urban Company", bank: "Unknown", createdAt: new Date("2026-11-27T11:00:00Z") },
    ]);
    expect(r.get("receipt")?.id).toBe("card");
  });
  it("does not match two card alerts on different cards", () => {
    const r = findParsedTransactionDuplicates([
      { ...base, id: "a", date: new Date("2026-11-27T00:00:00Z"), last4: "5018", merchant: "Blinkit" },
      { ...base, id: "b", date: new Date("2026-11-27T00:00:00Z"), last4: "3019", merchant: "Blinkit", createdAt: new Date("2026-11-27T11:00:00Z") },
    ]);
    expect(r.size).toBe(0);
  });
});
