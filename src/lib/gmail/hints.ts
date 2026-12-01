// Review hints for imports that are usually not real spending or income:
// money moved between the user's own accounts, and salary (already counted
// as the month's income). The Sync screen suggests dismissing these; the
// user can still add them.
export type ImportHint = "ownTransfer" | "salary" | null;

const SALARY = /\b(payroll|salary|sal cr|salary credit)\b/i;

function tokens(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(t => t.length >= 3 && t !== "mr" && t !== "mrs" && t !== "ms");
}

// At least two parts of the user's name appear in the payee ("RALLABANDI M
// REVANTH KUMAR", "Mr. RALLABANDI M REV"). A payee token may be a bank's
// truncation of a name part ("rev" for "revanth"). One shared word alone
// (a relative with the same surname) is not enough.
export function looksLikeOwnTransfer(payee: string | null, userName: string | null): boolean {
  if (!payee || !userName) return false;
  const nameParts = tokens(userName);
  if (nameParts.length < 2) return false;
  const payeeParts = tokens(payee);
  const hits = nameParts.filter(n => payeeParts.some(p => n === p || (p.length >= 3 && n.startsWith(p))));
  return hits.length >= 2;
}

export function importHint(
  t: { merchant: string | null; transactionType: string; rawSnippet: string | null },
  userName: string | null,
): ImportHint {
  if (t.transactionType === "CREDIT" && (SALARY.test(t.merchant ?? "") || SALARY.test(t.rawSnippet ?? ""))) return "salary";
  if (looksLikeOwnTransfer(t.merchant, userName)) return "ownTransfer";
  return null;
}
