// Reads a credit-card "your statement is ready" email: total due, due date
// and which card. The bank's total is the truth for that bill, so sync
// stores it as a confirmed CardStatement instead of asking the user to
// confirm an estimate. Covers ICICI, Axis, IndusInd and OneCard formats
// seen in real mail; anything unrecognised returns null and is ignored.

export type StatementEmail = {
  totalDue: number;
  dueDate: string | null; // YYYY-MM-DD
  minimumDue: number | null;
  /** The bill's closing date when the email states the period, else null. */
  statementDate: string | null;
  last4: string | null; // 4 digits, or 2 when the bank only shows "XX71"
  bankHint: string | null;
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const mon = (s: string) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
const pad = (n: number) => String(n).padStart(2, "0");
const year = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

export function isStatementEmail(text: string): boolean {
  return /credit card statement|card statement for|statement for the period/i.test(text) && /total (amount )?due/i.test(text);
}

function findDate(s: string): string | null {
  let m = s.match(/\b(\d{1,2})-(\d{1,2})-(\d{4})\b/); // 21-11-2026
  if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  m = s.match(/\b(\d{1,2})[- ]([A-Za-z]{3})[a-z]*,?[- ](\d{2,4})\b/); // 05-Dec-26, 22 Nov, 2026
  if (m && mon(m[2]) > 0) return `${year(m[3])}-${pad(mon(m[2]))}-${pad(+m[1])}`;
  m = s.match(/\b([A-Za-z]{3,9}) (\d{1,2}),? (\d{4})\b/); // November 20, 2026
  if (m && mon(m[1]) > 0) return `${m[3]}-${pad(mon(m[1]))}-${pad(+m[2])}`;
  return null;
}

export function parseStatementEmail(text: string): StatementEmail | null {
  if (!isStatementEmail(text)) return null;
  const t = text.replace(/\s+/g, " ");

  // Axis puts the labels in a table header and the values after them, so
  // allow a run of non-digits between "Total Amount Due" and the number.
  const total = t.match(/total (?:amount )?due[^0-9]{0,90}?([\d,]+(?:\.\d{1,2})?)/i);
  if (!total) return null;
  const totalDue = parseFloat(total[1].replace(/,/g, ""));
  if (!Number.isFinite(totalDue)) return null;

  const dueAt = t.search(/due date|due by|payment due/i);
  const dueDate = dueAt >= 0 ? findDate(t.slice(dueAt, dueAt + 160)) : null;

  const min = t.match(/minimum (?:amount )?due[^0-9]{0,40}?([\d,]+(?:\.\d{1,2})?)/i);
  const minimumDue = min ? parseFloat(min[1].replace(/,/g, "")) : null;
  // "for the period 16-Oct-26 to 15-Nov-26", "period October 3 2026 to November 2, 2026"
  const period = t.match(/period[^.]{0,60}? to ([A-Za-z0-9 ,-]{6,24})/i);
  const statementDate = period ? findDate(period[1]) : null;

  const four = t.match(/(?:card(?: number| no\.?)?|ending(?: in)?)\s*(?:[X*]{2,4}[\s-]?){0,3}[X*]*(\d{4})\b/i);
  const two = four ? null : t.match(/ending\s*[X*]{2}(\d{2})\b/i);
  const last4 = four?.[1] ?? two?.[1] ?? null;

  const bankHint = /onecard|one credit card|federal bank/i.test(t) ? "Federal Bank"
    : /indusind/i.test(t) ? "IndusInd Bank"
    : /axis bank/i.test(t) ? "Axis Bank"
    : /icici/i.test(t) ? "ICICI Bank"
    : null;

  return { totalDue, dueDate, minimumDue, statementDate, last4, bankHint };
}

type MatchCard = { id: string; last4: string | null; bank: string | null };

// Exact last4, then the 2-digit tail some banks show, then the only card
// of that bank. Never guesses between two cards.
export function matchStatementCard(s: StatementEmail, cards: MatchCard[]): MatchCard | null {
  if (s.last4?.length === 4) return cards.find(c => c.last4 === s.last4) ?? null;
  if (s.last4?.length === 2) {
    const hits = cards.filter(c => c.last4?.endsWith(s.last4!));
    if (hits.length === 1) return hits[0];
  }
  if (s.bankHint) {
    const hits = cards.filter(c => (c.bank ?? "").toLowerCase().includes(s.bankHint!.split(" ")[0].toLowerCase()));
    if (hits.length === 1) return hits[0];
  }
  return null;
}
