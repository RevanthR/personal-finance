import type { ExtractedTransaction } from "./extract";

// Bypasses Gemini entirely for a handful of very common, tightly-structured
// Indian bank/UPI alert phrasings — the amount/date/merchant sit in a fixed
// spot, so a narrow regex is exact where Gemini would just be paying to
// confirm the obvious. Deliberately starts with a SMALL, conservative set:
// wrong data slipping through untouched (a regex misreading an amount)
// is worse than one avoidable Gemini call, so a template only applies when
// it matches tightly enough to extract every required field with no
// ambiguity — anything that doesn't match falls straight through to
// Gemini, same as today.
//
// This is a starting scaffold, not exhaustive bank coverage: it was built
// from common phrasing patterns, not a corpus of this user's actual raw
// emails (those aren't stored — only a short display snippet is). Extend
// the TEMPLATES list below as new bank formats are recognized; each entry
// is independent and self-contained.

interface Template {
  name: string;
  pattern: RegExp;
  build: (m: RegExpMatchArray) => ExtractedTransaction;
}

function toAmount(raw: string): number {
  return parseFloat(raw.replace(/,/g, ""));
}

// Merchant names in these alerts are a short run of words with no period
// in them — excluding "." from the character class (and matching lazily,
// stopping at the first sentence-ending punctuation or trailing phrase)
// is what actually keeps this from bleeding into the rest of the email,
// unlike a greedy match that happily swallows "TOOPS COFFEE. Available
// balance is Rs.12" as if that were all one merchant name.
const MERCHANT = String.raw`([A-Za-z0-9 &'-]{2,40}?)(?=[.,]|\s+(?:on|via|using|If|Available|Avl|Thank|Your|Ref|Info)\b|$)`;

const TEMPLATES: Template[] = [
  // "Rs.350.00 has been debited from your account ... at TOOPS COFFEE."
  {
    name: "generic-debit-account",
    pattern: new RegExp(
      String.raw`Rs\.?\s?([\d,]+\.?\d{0,2})\s+has been debited from (?:your )?(?:a\/c|account)(?:\s+(?:no\.?|number)?\s*[Xx*]*(\d{2,6}))?.{0,80}?(?:at|towards|to)\s+${MERCHANT}`,
      "i",
    ),
    build: (m) => ({
      isTransaction: true,
      bank: null,
      amount: toAmount(m[1]),
      currency: "INR",
      convertedInrAmount: null,
      approxInrRate: null,
      merchant: m[3].trim(),
      date: null,
      transactionTime: null,
      last4: m[2] ?? null,
      transactionType: "debit",
      paymentMethod: "other",
      subcategory: null,
    }),
  },
  // "You have spent Rs.1,234.56 on your Card ending 4521 at SWIGGY."
  {
    name: "generic-card-spend",
    pattern: new RegExp(
      String.raw`(?:you\s?(?:have)?\s?spent|spent)\s+Rs\.?\s?([\d,]+\.?\d{0,2})\s+on\s+your\s+card\s+ending\s+(\d{4}).{0,40}?at\s+${MERCHANT}`,
      "i",
    ),
    build: (m) => ({
      isTransaction: true,
      bank: null,
      amount: toAmount(m[1]),
      currency: "INR",
      convertedInrAmount: null,
      approxInrRate: null,
      merchant: m[3].trim(),
      date: null,
      transactionTime: null,
      last4: m[2],
      transactionType: "debit",
      paymentMethod: "creditCard",
      subcategory: null,
    }),
  },
  // Axis Bank's own alert template — verified against real emails (both
  // the ₹350 and ₹570 TOOPS COFFE charges from this account): a table-based
  // HTML layout, so \s+ has to absorb long runs of "\r\n" plus variable
  // indentation between every label/value instead of a single space.
  // "Here's the summary of your Axis Bank Credit Card Transaction:
  //  Transaction Amount: INR 350  Merchant Name: TOOPS COFFE
  //  Axis Bank Credit Card No. XX7271  Date & Time: 20-07-2026, 19:03:40 IST"
  {
    name: "axis-bank-transaction-summary",
    pattern: new RegExp(
      String.raw`the summary of your Axis Bank Credit Card Transaction:\s*Transaction Amount:\s*INR\s*([\d,]+\.?\d{0,2})\s*Merchant Name:\s*([A-Za-z0-9 &'.-]{2,40}?)\s*Axis Bank Credit Card No\.?\s*XX(\d{2,6})\s*Date\s*&\s*Time:\s*(\d{2})-(\d{2})-(\d{4}),\s*(\d{2}):(\d{2}):\d{2}`,
      "i",
    ),
    build: (m) => ({
      isTransaction: true,
      bank: "Axis Bank",
      amount: toAmount(m[1]),
      currency: "INR",
      convertedInrAmount: null,
      approxInrRate: null,
      merchant: m[2].trim(),
      date: `${m[6]}-${m[5]}-${m[4]}`,
      transactionTime: `${m[7]}:${m[8]}`,
      last4: m[3],
      transactionType: "debit",
      paymentMethod: "creditCard",
      subcategory: null,
    }),
  },
  // IndusInd Bank's credit-card BILL PAYMENT confirmation — distinct from a
  // card charge (see extract.ts's payment-method guidance, and the CC-bug
  // investigation this template's exact sample email came from). Deliberately
  // NOT paymentMethod "creditCard": this is money paid TOWARD the bill, not
  // spent using the card, and that distinction is what routes it to the
  // "settle" flow (findEntryMatches marks the card's CardStatement paid)
  // instead of being logged as a spend against the card.
  // "Thank you for your Payment of INR 33,991.00 towards your IndusInd Bank
  //  Credit Card. Your payment is credited to your Credit Card account on
  //  20/07/2026."
  {
    name: "indusind-bill-payment",
    pattern: new RegExp(
      String.raw`Thank you for your Payment of INR\s*([\d,]+\.?\d{0,2})\s*towards your IndusInd Bank Credit Card\.\s*Your payment is credited to your Credit Card account on (\d{2})\/(\d{2})\/(\d{4})`,
      "i",
    ),
    build: (m) => ({
      isTransaction: true,
      bank: "IndusInd Bank",
      amount: toAmount(m[1]),
      currency: "INR",
      convertedInrAmount: null,
      approxInrRate: null,
      merchant: "IndusInd Bank Credit Card",
      date: `${m[4]}-${m[3]}-${m[2]}`,
      transactionTime: null,
      last4: null,
      transactionType: "credit",
      paymentMethod: "other",
      subcategory: null,
    }),
  },
  // Bank alerts seen in real mail (Nov 2026). Each is a fixed bank format, so
  // a regex is exact, instant and costs no Gemini call. Anything that does
  // not match falls through to Gemini as before.

  // "Your ICICI Bank Credit Card XX5018 has been used for a transaction of
  //  INR 364.00 on Nov 04, 2026 at 03:40:30. Info: UPI-080696693408-ZEPTO MA."
  {
    name: "icici-card-spend",
    pattern: new RegExp(
      String.raw`ICICI Bank Credit Card XX(\d{4}) has been used for a transaction of (INR|USD|EUR|GBP|AED|SGD)\s*([\d,]+\.?\d{0,2}) on ([A-Za-z]{3}) (\d{1,2}), (\d{4}) at (\d{2}):(\d{2}):\d{2}\. Info: (?:UPI-\d+-)?(.{2,40}?)\. The Available`,
      "i",
    ),
    build: (m) => tx({
      bank: "ICICI Bank", currency: m[2], amount: m[3], merchant: m[9], last4: m[1],
      date: isoDate(m[6], monthNum(m[4]), m[5]), time: `${m[7]}:${m[8]}`, type: "debit", method: "creditCard",
    }),
  },
  // "...payment of INR 2399.00 towards Anthropic, with Standing Instruction
  //  Yb3cC7QC3v, on 14/10/2026, through your ICICI Bank Credit Card 3019."
  {
    name: "icici-card-standing-instruction",
    pattern: new RegExp(
      String.raw`payment of (INR|USD)\s*([\d,]+\.?\d{0,2}) towards (.{2,40}?), with Standing Instruction \S+, on (\d{2})\/(\d{2})\/(\d{4}), through your ICICI Bank Credit Card (\d{4})`,
      "i",
    ),
    build: (m) => tx({
      bank: "ICICI Bank", currency: m[1], amount: m[2], merchant: m[3], last4: m[7],
      date: isoDate(m[6], m[5], m[4]), type: "debit", method: "creditCard",
    }),
  },
  // Card BILL payment received: a credit, funded from a bank account, so
  // paymentMethod "other" (see extract.ts's payment-method guidance).
  // "We have received payment of INR 7525.97 on your ICICI Bank Credit Card
  //  account 5241 XXXX XXXX 1001 on 17-Oct-2026."
  {
    name: "icici-card-bill-payment",
    pattern: new RegExp(
      String.raw`received payment of INR\s*([\d,]+\.?\d{0,2}) on your ICICI Bank Credit Card account [\dX ]*?(\d{4}) on (\d{2})-([A-Za-z]{3})-(\d{4})`,
      "i",
    ),
    build: (m) => tx({
      bank: "ICICI Bank", amount: m[1], merchant: "ICICI Bank Credit Card", last4: m[2],
      date: isoDate(m[5], monthNum(m[4]), m[3]), type: "credit", method: "other",
    }),
  },
  // "You have made an online payment of INR 400274.00 towards EARLYSALARY
  //  SERVICES PRIVATE LIMITED (CASHFREE ...) from your Account XX602 on Nov 11, 2026"
  {
    name: "icici-netbanking-payment",
    pattern: new RegExp(
      String.raw`online payment of INR\s*([\d,]+\.?\d{0,2}) towards (.{2,60}?)(?: \(.*?\))? from your Account XX(\d+) on ([A-Za-z]{3}) (\d{1,2}), (\d{4})`,
      "i",
    ),
    build: (m) => tx({
      bank: "ICICI Bank", amount: m[1], merchant: m[2], last4: m[3],
      date: isoDate(m[6], monthNum(m[4]), m[5]), type: "debit", method: "other",
    }),
  },
  // OneCard (Federal Bank): "Your Federal Bank One Credit Card ending in 5974
  //  was used to make a payment. Amount: INR 78599.00 Merchant: CAS*ROI NET
  //  SOLUTION PR Date: 18/10/2026 Time: 11:46:57"
  {
    name: "onecard-spend",
    pattern: new RegExp(
      String.raw`Credit Card ending in (\d{4}) was used to make a payment\.\s*Amount:\s*(INR|USD|EUR|GBP|AED|SGD)\s*([\d,]+\.?\d{0,2})\s*Merchant:\s*(.{2,40}?)\s*Date:\s*(\d{2})\/(\d{2})\/(\d{4})\s*Time:\s*(\d{2}):(\d{2})`,
      "i",
    ),
    build: (m) => tx({
      bank: "Federal Bank", currency: m[2], amount: m[3], merchant: m[4], last4: m[1],
      date: isoDate(m[7], m[6], m[5]), time: `${m[8]}:${m[9]}`, type: "debit", method: "creditCard",
    }),
  },
  // "The transaction on your IndusInd Bank Credit Card ending 2345 for USD
  //  29.50 on 09-11-2026 11:14:02 am at Figma is Approved."
  {
    name: "indusind-card-spend",
    pattern: new RegExp(
      String.raw`IndusInd Bank Credit Card ending (\d{4}) for (INR|USD|EUR|GBP|AED|SGD)\s*([\d,]+\.?\d{0,2}) on (\d{2})-(\d{2})-(\d{4}) (\d{1,2}):(\d{2}):\d{2} ?(am|pm) at (.{2,40}?) is Approved`,
      "i",
    ),
    build: (m) => tx({
      bank: "IndusInd Bank", currency: m[2], amount: m[3], merchant: m[10], last4: m[1],
      date: isoDate(m[6], m[5], m[4]), time: to24h(m[7], m[8], m[9]), type: "debit", method: "creditCard",
    }),
  },
  // "Rs.4720.00 is debited from your account ending 8933 towards VPA
  //  ****desk@hdfcbank (HDFC LIMITED BILLDESK) on 05-11-26."
  {
    name: "hdfc-upi-debit",
    pattern: new RegExp(
      String.raw`Rs\.?\s?([\d,]+\.?\d{0,2}) (?:is|has been) debited from your account ending (\d{4}) towards VPA \S+ \((.{2,60}?)\) on (\d{2})-(\d{2})-(\d{2})`,
      "i",
    ),
    build: (m) => tx({
      bank: "HDFC Bank", amount: m[1], merchant: m[3], last4: m[2],
      date: isoDate(`20${m[6]}`, m[5], m[4]), type: "debit", method: "upi",
    }),
  },
  // "Your A/C XXXXX370335 Debited INR 44000.00 on 10/11/26 -Transferred to
  //  Mr. RALLABANDI M REV. Avl Balance"
  {
    name: "sbi-account-debit-transfer",
    pattern: new RegExp(
      String.raw`Your A\/C X*(\d{4,}) Debited INR\s*([\d,]+\.?\d{0,2}) on (\d{2})\/(\d{2})\/(\d{2}) -?\s*Transferred to (.{2,40}?)\.\s*Avl`,
      "i",
    ),
    build: (m) => tx({
      bank: "SBI", amount: m[2], merchant: m[6], last4: m[1],
      date: isoDate(`20${m[5]}`, m[4], m[3]), type: "debit", method: "other",
    }),
  },
  // "Your A/C XXXXX370335 has a debit by NACH of Rs 4566.00 on 05/11/26."
  {
    name: "sbi-nach-debit",
    pattern: new RegExp(
      String.raw`Your A\/C X*(\d{4,}) has a debit by NACH of Rs\.?\s?([\d,]+\.?\d{0,2}) on (\d{2})\/(\d{2})\/(\d{2})`,
      "i",
    ),
    build: (m) => tx({
      bank: "SBI", amount: m[2], merchant: "NACH auto-debit", last4: m[1],
      date: isoDate(`20${m[5]}`, m[4], m[3]), type: "debit", method: "other",
    }),
  },
];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
function monthNum(mon: string): string {
  return String(MONTHS.indexOf(mon.slice(0, 3).toLowerCase()) + 1).padStart(2, "0");
}
function isoDate(y: string, m: string, d: string): string | null {
  if (m === "00") return null;
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}
function to24h(h: string, min: string, ampm: string): string {
  let hour = Number(h) % 12;
  if (ampm.toLowerCase() === "pm") hour += 12;
  return `${String(hour).padStart(2, "0")}:${min}`;
}

function tx(f: {
  bank: string; amount: string; merchant: string; last4: string | null; date: string | null;
  currency?: string; time?: string; type: "debit" | "credit"; method: "creditCard" | "upi" | "debitCard" | "other";
}): ExtractedTransaction {
  return {
    isTransaction: true,
    bank: f.bank,
    amount: toAmount(f.amount),
    currency: (f.currency ?? "INR").toUpperCase(),
    convertedInrAmount: null,
    approxInrRate: null,
    merchant: f.merchant.replace(/\s+/g, " ").trim(),
    date: f.date,
    transactionTime: f.time ?? null,
    last4: f.last4,
    transactionType: f.type,
    paymentMethod: f.method,
    subcategory: null,
  };
}

// Returns a confident extraction from a known template, or null (meaning
// "fall through to Gemini") — never a partial/best-effort guess.
export function tryKnownTemplate(text: string): ExtractedTransaction | null {
  for (const t of TEMPLATES) {
    const m = text.match(t.pattern);
    if (!m) continue;
    const result = t.build(m);
    if (!result.amount || result.amount <= 0) continue;
    return result;
  }
  return null;
}
