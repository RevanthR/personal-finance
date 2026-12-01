// Some banks (ICICI among them) print a 12-hour clock with no AM/PM:
// "at 09:11" for a 9:11 pm purchase. The alert email lands within minutes
// of the transaction, so of the two readings (h and h+12) the right one is
// the latest that is not after the email's own arrival time (India time).
// Returns the time unchanged when it is already unambiguous, when there is
// no email time to compare, or when the email arrived on a different day.
const IST_OFFSET_MIN = 5.5 * 60;
const SLACK_MIN = 10; // bank clock vs mail server clock drift

export function reconcileClockTime(time: string | null, txnDate: string | null, emailReceivedAt: Date | null): string | null {
  if (!time || !emailReceivedAt) return time;
  const m = time.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return time;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h === 0 || h > 12) return time; // 00:xx and 13:00+ are already 24-hour

  const ist = new Date(emailReceivedAt.getTime() + IST_OFFSET_MIN * 60_000);
  const emailDay = ist.toISOString().slice(0, 10);
  if (txnDate && txnDate.slice(0, 10) !== emailDay) return time;
  const emailMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  const base = (h % 12) * 60 + min; // 12:xx counts as 00:xx in the AM reading
  const options = [base, base + 720].filter(c => c <= emailMin + SLACK_MIN);
  if (options.length === 0) return time;
  const best = Math.max(...options);
  return `${String(Math.floor(best / 60)).padStart(2, "0")}:${String(best % 60).padStart(2, "0")}`;
}
