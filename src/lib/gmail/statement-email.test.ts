import { describe, it, expect } from "vitest";
import { parseStatementEmail, matchStatementCard, isStatementEmail } from "./statement-email";

// Trimmed real statement email bodies, Nov 2026.
const icici = "Credit Card Statement Payment due by November 20, 2026 ICICI Bank Credit Card XX1001 Minimum Amount Due: ₹2470.00 Total Amount Due: ₹49202.95 Pay now: iMobile Net Banking";
const axis = "Dear Customer, Please find enclosed your credit card statement for NOVEMBER 2026. Airtel Axis Bank Mastercard Credit Card Statement ending XX71 Total Amount Due INR Minimum Amount Due (INR) Payment Due Date (DD-MM-YYYY) 108225.22 Dr 5411.27 Dr 21-11-2026";
const indus = "Banner Credit Card statement for the period16-Oct-26 to 15-Nov-26 is attached for card number XXXX XXXX XXXX 2345. Total Due: ₹ 81229.00 DR Minimum Due ₹ 1846.00 Due Date: 05-Dec-26 You can make payments";
const onecard = "Your Federal Bank One Credit Card statement for November 2026 banner Hi Revanthkumar, Total amount due ₹ 80,453 Minimum amount due ₹ 4,022 Payment due date 22 Nov, 2026 Steps to Pay";
const cards = [
  { id: "icici", last4: "1001", bank: "ICICI Bank" },
  { id: "amazon", last4: "3019", bank: "ICICI Bank" },
  { id: "axis", last4: "7271", bank: "Axis Bank" },
  { id: "indus", last4: "2345", bank: "IndusInd Bank" },
  { id: "one", last4: "5974", bank: "Federal Bank" },
];

describe("parseStatementEmail", () => {
  it("ICICI", () => {
    const s = parseStatementEmail(icici)!;
    expect(s).toMatchObject({ totalDue: 49202.95, dueDate: "2026-11-20", last4: "1001", minimumDue: 2470 });
    expect(matchStatementCard(s, cards)?.id).toBe("icici");
  });
  it("Axis (table layout, 2-digit card tail)", () => {
    const s = parseStatementEmail(axis)!;
    expect(s).toMatchObject({ totalDue: 108225.22, dueDate: "2026-11-21", last4: "71" });
    expect(matchStatementCard(s, cards)?.id).toBe("axis");
  });
  it("IndusInd", () => {
    const s = parseStatementEmail(indus)!;
    expect(s).toMatchObject({ totalDue: 81229, dueDate: "2026-12-05", last4: "2345", minimumDue: 1846, statementDate: "2026-11-15" });
    expect(matchStatementCard(s, cards)?.id).toBe("indus");
  });
  it("OneCard (no card number, matched by bank)", () => {
    const s = parseStatementEmail(onecard)!;
    expect(s).toMatchObject({ totalDue: 80453, dueDate: "2026-11-22" });
    expect(matchStatementCard(s, cards)?.id).toBe("one");
  });
  it("ignores a transaction alert", () => {
    expect(isStatementEmail("Your ICICI Bank Credit Card XX5018 has been used for a transaction of INR 364.00")).toBe(false);
  });
  it("never guesses between two cards of one bank", () => {
    expect(matchStatementCard({ totalDue: 1, dueDate: null, minimumDue: null, statementDate: null, last4: null, bankHint: "ICICI Bank" }, cards)).toBeNull();
  });
});
