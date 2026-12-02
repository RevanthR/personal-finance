/**
 * Card billing-cycle date helpers. The passbook rules (owed, bills,
 * payments) live in src/lib/card-ledger.ts.
 *
 * No React, no DB imports. Pure, safe anywhere.
 */

// ── Cycle date math ─────────────────────────────────────────────────────────
// A card cuts its statement on a fixed day of the month. A day past the end
// of a short month (Feb, or the 31st) clamps to the last real day. Every
// date here is built at UTC midnight so it lines up with how AdHocItem
// dates come back from the DB, regardless of server timezone.

function daysInUtcMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** The statement date for a given month, clamped to a valid day. UTC midnight. */
export function statementDateFor(year: number, month0: number, statementDay: number): Date {
  return new Date(Date.UTC(year, month0, Math.min(statementDay, daysInUtcMonth(year, month0))));
}

/**
 * The most recent statement date that has already passed (today counts).
 * This is also the moment the currently-open cycle started accumulating.
 */
export function currentCycleOpen(statementDay: number, asOf: Date): Date {
  const thisMonth = statementDateFor(asOf.getUTCFullYear(), asOf.getUTCMonth(), statementDay);
  return asOf.getTime() >= thisMonth.getTime()
    ? thisMonth
    : statementDateFor(asOf.getUTCFullYear(), asOf.getUTCMonth() - 1, statementDay);
}

/** The next statement date, when the currently-open cycle will close. */
export function nextCycleClose(statementDay: number, asOf: Date): Date {
  const open = currentCycleOpen(statementDay, asOf);
  return statementDateFor(open.getUTCFullYear(), open.getUTCMonth() + 1, statementDay);
}

/** The statement date one cycle before `statementDate`. */
export function prevStatementDate(statementDay: number, statementDate: Date): Date {
  return statementDateFor(statementDate.getUTCFullYear(), statementDate.getUTCMonth() - 1, statementDay);
}

/**
 * The payment due date for a statement cut on `statementDate`. When the due
 * day is earlier in the month than the statement day, payment is due the
 * following month (a card that cuts the 25th and is due the 5th).
 */
export function dueDateFor(statementDate: Date, statementDay: number, dueDay: number): Date {
  const y = statementDate.getUTCFullYear();
  // Date.UTC normalises a month index of 12 into January of the next year.
  const m = statementDate.getUTCMonth() + (dueDay < statementDay ? 1 : 0);
  return new Date(Date.UTC(y, m, Math.min(dueDay, daysInUtcMonth(y, m))));
}
