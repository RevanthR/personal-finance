import { describe, it, expect } from "vitest";
import { tryKnownTemplate } from "./known-templates";
import type { ExtractedTransaction } from "./extract";

// Real alert texts (trimmed), Nov 2026.
const cases: [string, string, Partial<ExtractedTransaction>][] = [
  ["icici spend (upi on card)",
    "Dear Customer, Your ICICI Bank Credit Card XX5018 has been used for a transaction of INR 364.00 on Nov 04, 2026 at 03:40:30. Info: UPI-080696693408-ZEPTO MA. The Available Credit Limit on your card is",
    { bank: "ICICI Bank", amount: 364, last4: "5018", merchant: "ZEPTO MA", date: "2026-11-04", transactionTime: "03:40", paymentMethod: "creditCard" }],
  ["icici spend",
    "Your ICICI Bank Credit Card XX1001 has been used for a transaction of INR 49,000.00 on Nov 03, 2026 at 10:00:39. Info: PNB*ROI NET SOLUTION P. The Available Credit Limit",
    { amount: 49000, last4: "1001", merchant: "PNB*ROI NET SOLUTION P" }],
  ["icici standing instruction",
    "We have successfully processed your payment of INR 2399.00 towards Anthropic, with Standing Instruction Yb3cC7QC3v, on 14/10/2026, through your ICICI Bank Credit Card 3019. Click here",
    { amount: 2399, merchant: "Anthropic", last4: "3019", date: "2026-10-14", paymentMethod: "creditCard" }],
  ["icici bill payment",
    "We have received payment of INR 7525.97 on your ICICI Bank Credit Card account 5241 XXXX XXXX 1001 on 17-Oct-2026. Looking forward",
    { amount: 7525.97, last4: "1001", date: "2026-10-17", transactionType: "credit", paymentMethod: "other" }],
  ["icici netbanking",
    "You have made an online payment of INR 400274.00 towards EARLYSALARY SERVICES PRIVATE LIMITED (CASHFREE PAYMENTS INDIA PVT LTD) from your Account XX602 on Nov 11, 2026",
    { amount: 400274, merchant: "EARLYSALARY SERVICES PRIVATE LIMITED", date: "2026-11-11", paymentMethod: "other" }],
  ["onecard",
    "Your Federal Bank One Credit Card ending in 5974 was used to make a payment. Amount: INR 78599.00 Merchant: CAS*ROI NET SOLUTION PR Date: 18/10/2026 Time: 11:46:57 If you",
    { bank: "Federal Bank", amount: 78599, last4: "5974", merchant: "CAS*ROI NET SOLUTION PR", date: "2026-10-18", transactionTime: "11:46" }],
  ["indusind foreign spend",
    "The transaction on your IndusInd Bank Credit Card ending 2345 for USD 29.50 on 09-11-2026 11:14:02 am at Figma is Approved. Available Limit",
    { currency: "USD", amount: 29.5, last4: "2345", merchant: "Figma", date: "2026-11-09", transactionTime: "11:14" }],
  ["hdfc upi",
    "Rs.4720.00 is debited from your account ending 8933 towards VPA ****************desk@hdfcbank (HDFC LIMITED BILLDESK) on 05-11-26. UPI transaction",
    { bank: "HDFC Bank", amount: 4720, last4: "8933", merchant: "HDFC LIMITED BILLDESK", date: "2026-11-05", paymentMethod: "upi" }],
  ["sbi transfer",
    "Greetings from SBI ! Your A/C XXXXX370335 Debited INR 44000.00 on 10/11/26 -Transferred to Mr. RALLABANDI M REV. Avl Balance INR 20175.91",
    { bank: "SBI", amount: 44000, merchant: "Mr. RALLABANDI M REV", date: "2026-11-10" }],
  ["sbi nach",
    "Your A/C XXXXX370335 has a debit by NACH of Rs 4566.00 on 05/11/26. Avl Bal",
    { amount: 4566, date: "2026-11-05" }],
];

describe("tryKnownTemplate", () => {
  for (const [name, text, expected] of cases) {
    it(name, () => {
      const r = tryKnownTemplate(text);
      expect(r).not.toBeNull();
      expect(r).toMatchObject(expected);
    });
  }
  it("ignores a non-transaction", () => {
    expect(tryKnownTemplate("Your statement for October is ready. Login to view.")).toBeNull();
  });
});
