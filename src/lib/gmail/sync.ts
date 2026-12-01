import { db } from "@/lib/db";
import { getGmailClientForUser, isInvalidGrantError } from "./client";
import { extractTransaction, extractTransactionsBatch, isQuotaError, MODEL, type ExtractedTransaction } from "./extract";
import { logGeminiCall } from "./gemini-usage";
import { matchCard, normalizeLast4 } from "./card-match";
import { reconcileClockTime } from "./clock-time";
import { isStatementEmail, parseStatementEmail, matchStatementCard } from "./statement-email";
import { confirmStatementFromEmail } from "@/lib/cards-db";
import { maybeAutoAdd } from "./auto-add";
import { getInrRate } from "./fx-rate";
import { sendPushToUser, closePushForUser, GMAIL_SYNC_PUSH_TAG } from "@/lib/push";
import { hasAmountSignal } from "./amount-signal";
import { tryKnownTemplate } from "./known-templates";
import { listCandidatesViaHistory, listCandidatesViaSearch, extractSenderEmail } from "./candidates";
import { runPool } from "./pool";
import { isAccessAllowed } from "@/lib/plans";
import type { gmail_v1 } from "googleapis";
import type { ParsedTransactionPaymentMethod, ParsedTransactionType } from "@/generated/prisma/client";

// Coarse, cheap pre-filter run entirely inside Gmail's search. Narrows
// down to plausible bank/bill-aggregator emails (credit card, debit card,
// UPI) so the (rate-limited, per-call) Gemini extraction step only runs
// against likely candidates, not the whole inbox. Also excludes obvious
// marketing subjects (EMI offers, rewards, job alerts) that otherwise
// crowd out real alerts within the maxResults cap and waste Gemini quota.
// The category exclusions are free — Gmail already auto-buckets
// Promotions/Social mail, so this drops a lot of noise before anything is
// even fetched, let alone billed.
const SEARCH_FILTER =
  '(subject:(transaction OR spent OR debited OR credited OR alert OR payment OR upi OR statement OR bill OR billed OR "a/c" OR refund OR refunded OR reversal OR reversed OR rrn OR chargeback OR purchase OR purchased OR withdrawal OR withdrawn OR deposit OR deposited OR recharge OR recharged OR neft OR imps OR rtgs OR netbanking OR autopay OR "auto-pay" OR "auto debit" OR txn OR "money received" OR "amount debited" OR "amount credited" OR "card ending") '
  + 'OR from:(alert OR alerts OR notification OR notifications OR bank OR onecard OR cred OR card OR razorpay OR payu OR cashfree OR billdesk OR ccavenue OR instamojo OR juspay OR paytm OR phonepe)) '
  + '-subject:(reward OR rewards OR EMI OR luxury OR deals OR podcast OR insights OR maintenance OR loan OR hiring OR job OR jobs OR "capital gains" OR "wealth insights" OR "under maintenance") '
  // "alert"/"alerts" in from:(...) above substring-matches job-alert senders
  // (jobalerts-noreply@linkedin.com) that the subject exclusion above can't
  // catch (their subjects are just job titles, no "job" text at all) —
  // these were crowding real bank mail out of the 25-result cap.
  + '-from:(linkedin OR indeed OR naukri OR glassdoor) '
  + '-category:promotions -category:social';

function searchQuery(lookbackDays = 7): string {
  return `newer_than:${lookbackDays}d ${SEARCH_FILTER}`;
}

const PAYMENT_METHOD_MAP: Record<string, ParsedTransactionPaymentMethod> = {
  creditCard: "CREDIT_CARD",
  upi: "UPI",
  debitCard: "DEBIT_CARD",
  other: "OTHER",
};

const TRANSACTION_TYPE_MAP: Record<string, ParsedTransactionType> = {
  debit: "DEBIT",
  credit: "CREDIT",
  refund: "REFUND",
};

// Sender-reputation gate, to save Gemini calls on senders that only ever
// send noise. It used to block any sender after 3 non-transactions in a
// row, which silently ate real alerts: banks send promos, OTPs and
// statements from the same address as their transaction alerts (Axis,
// HDFC, SBI and OneCard all got blocked this way in Nov 2026). Now a
// sender is skipped only if it has NEVER produced a transaction, has a
// long non-transaction streak, and does not look like a bank, card or
// payment sender. One in every PROBE_INTERVAL is still let through.
const REPUTATION_SKIP_THRESHOLD = 10;
const REPUTATION_PROBE_INTERVAL = 10;

// Senders that must never be skipped: any bank, card issuer or payment
// gateway address. These mix real alerts with noise from one address.
const FINANCIAL_SENDER_KEYWORDS = [
  "bank", "card", "cred", "onecard", "upi", "pay", "razorpay", "payu", "cashfree", "billdesk", "ccavenue",
  "instamojo", "juspay", "paytm", "phonepe", "sbi", "hdfc", "icici", "axis", "kotak", "indusind", "yesbank",
  "yes.bank", "amex", "americanexpress", "citi", "sc.com", "federal", "idfc", "au.bank", "rbl", "hsbc",
];

function isFinancialSender(senderEmail: string | null): boolean {
  if (!senderEmail) return false;
  const s = senderEmail.toLowerCase();
  return FINANCIAL_SENDER_KEYWORDS.some(k => s.includes(k));
}

function isReputationBlocked(
  rep: { notTxnStreak: number; totalSeen: number; totalTxn: number } | null,
  senderEmail: string | null,
): boolean {
  if (isFinancialSender(senderEmail)) return false;
  if (!rep || rep.totalTxn > 0 || rep.notTxnStreak < REPUTATION_SKIP_THRESHOLD) return false;
  return rep.totalSeen % REPUTATION_PROBE_INTERVAL !== 0;
}

// Sent once a message's classification is known (transaction or not),
// regardless of whether that came from a known template, a solo Gemini
// call, or a batched one — keeps the streak accurate no matter which path
// produced the answer.
async function recordReputation(userId: string, senderEmail: string | null, wasTransaction: boolean): Promise<void> {
  if (!senderEmail) return;
  await db.gmailSenderReputation.upsert({
    where: { userId_senderEmail: { userId, senderEmail } },
    create: {
      userId,
      senderEmail,
      totalSeen: 1,
      totalTxn: wasTransaction ? 1 : 0,
      notTxnStreak: wasTransaction ? 0 : 1,
    },
    update: {
      totalSeen: { increment: 1 },
      totalTxn: wasTransaction ? { increment: 1 } : undefined,
      notTxnStreak: wasTransaction ? 0 : { increment: 1 },
    },
  });
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data, "base64").toString("utf-8");
}

function extractByMime(payload: gmail_v1.Schema$MessagePart | undefined, mimeType: string): string {
  if (!payload) return "";
  if (payload.mimeType === mimeType && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      const text = extractByMime(part, mimeType);
      if (text) return text;
    }
  }
  return "";
}

// Some bank templates ship a broken plain-text fallback (seen in the wild:
// a Federal Bank/OneCard email whose text/plain part was literally the
// string "null") while the real content sits in the HTML part right next
// to it. Picking "whichever part is found first" trusts that broken part.
// Instead, extract both and take whichever has more actual substance.
function extractPlainText(payload: gmail_v1.Schema$MessagePart | undefined): string {
  const html = extractByMime(payload, "text/html");
  const htmlText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const plainText = extractByMime(payload, "text/plain").trim();
  return htmlText.length > plainText.length ? htmlText : plainText;
}

type SyncResult = { synced: number; skipped: number; failed: number; error?: string };
type ProgressCallback = (processed: number, total: number) => void;

// How many messages to process at once. Each message is fully independent
// (its own Gmail fetch, and DB rows) so this is safe to run concurrently —
// no shared mutable state besides the plain counters below, and JS's
// single-threaded event loop makes a bare `counter++` safe across
// concurrent async work as long as no `await` splits the read and write.
const CONCURRENCY = 4;

// A single Gemini call handles at most this many emails at once — keeps
// the combined prompt and the array-shaped response small enough to stay
// reliable, and bounds how much work a single failed call (falling back
// to individual calls) has to redo.
const MAX_BATCH_SIZE = 8;

// Bank alert emails only ever show the foreign-currency amount, the actual
// INR-converted figure (with the bank's forex markup) is only known after
// settlement, a day or two later. Resolves the best available INR estimate
// in priority order: bank-stated conversion > live rate > Gemini's own
// rough estimate > raw number as a last resort (today's old behavior).
async function resolveInrAmount(
  extracted: ExtractedTransaction,
): Promise<{ amount: number; originalCurrency: string | null; originalAmount: number | null }> {
  const currency = (extracted.currency ?? "INR").toUpperCase();
  const rawAmount = extracted.amount!;

  if (currency === "INR") {
    return { amount: rawAmount, originalCurrency: null, originalAmount: null };
  }

  if (extracted.convertedInrAmount) {
    return { amount: extracted.convertedInrAmount, originalCurrency: currency, originalAmount: rawAmount };
  }

  const liveRate = await getInrRate(currency);
  if (liveRate) {
    return { amount: Math.round(rawAmount * liveRate * 100) / 100, originalCurrency: currency, originalAmount: rawAmount };
  }

  if (extracted.approxInrRate) {
    return { amount: Math.round(rawAmount * extracted.approxInrRate * 100) / 100, originalCurrency: currency, originalAmount: rawAmount };
  }

  // Every conversion signal failed — fall back to the raw number rather
  // than dropping the transaction. Still tagged with originalCurrency so
  // the review screen flags it as unconverted instead of showing it as a
  // confident INR figure.
  return { amount: rawAmount, originalCurrency: currency, originalAmount: rawAmount };
}

// Everything finalize() needs about a message — deliberately just the
// plain fields, not a Gmail API response shape, so phase 1 (a real fetch)
// and phase 2 (already-fetched candidates waiting on Gemini) can both
// produce it the same way.
type CandidateInfo = {
  id: string;
  text: string;
  senderEmail: string | null;
  internalDate: string | null | undefined;
  snippet: string | null | undefined;
};

export interface SyncOptions {
  // Skips the incremental history-based path entirely and always does a
  // full newer_than:7d search instead — a self-healing reconciliation
  // sweep run daily by the gmail-watch-renew cron, independent of whatever
  // state the historyId cursor is in. GmailSeenMessage dedup (below) makes
  // this cheap: anything already processed is filtered out before any
  // Gmail body fetch or Gemini call, so only genuinely-missed messages
  // actually get reprocessed.
  forceFullScan?: boolean;
  // Skips the "one sync at a time per user" lock — the daily reconciliation
  // cron should always run even if a webhook-triggered sync is mid-flight.
  bypassLock?: boolean;
  // Skips the "new transaction" push entirely — the manual "Sync now"
  // button is watched live (progress bar + list refresh), so a push for a
  // transaction already on screen is just noise.
  suppressPush?: boolean;
  // Full-scan window in days (default 7) and result cap (default 100).
  // A one-off catch-up rescan uses a longer window.
  lookbackDays?: number;
  maxMessages?: number;
}

// What the last run did, stored on GmailConnection.lastSyncStats so "why
// didn't X show up" has an answer without reading Vercel logs.
export type SyncStats = {
  at: string;
  mode: "history" | "search";
  candidates: number;
  alreadySeen: number;
  noText: number;
  noAmount: number;
  blocked: number;
  notTransaction: number;
  viaTemplate: number;
  viaGemini: number;
  // Card statement emails whose bill total was stored on the card.
  statements?: number;
  // Repeat-merchant spends added without review (auto-add.ts).
  autoAdded?: number;
  parsed: number;
  failed: number;
  // Gemini quota ran out mid-run; the rest wait for the next run.
  quotaHit?: boolean;
};

const SYNC_LOCK_MS = 4 * 60 * 1000;

export async function syncGmailForUser(userId: string, onProgress?: ProgressCallback, opts?: SyncOptions): Promise<SyncResult> {
  // Webhook and cron runs have no session, so the plan gate the pages and
  // APIs apply is checked here: no Gemini spend for a deactivated account
  // or an expired plan.
  const owner = await db.user.findUnique({ where: { id: userId }, select: { isActive: true, role: true, trialEndsAt: true, planExpiry: true } });
  if (!owner?.isActive || (owner.role !== "ADMIN" && !isAccessAllowed(owner))) {
    return { synced: 0, skipped: 0, failed: 0, error: "Account inactive or plan expired" };
  }

  const gmailClient = await getGmailClientForUser(userId);
  if (!gmailClient) return { synced: 0, skipped: 0, failed: 0, error: "Gmail not connected" };
  const gmail = gmailClient; // non-null, closed over below

  // Coalesce overlapping runs. Several bank emails landing together each
  // fire a Pub/Sub webhook; without this they start overlapping syncs that
  // race on the historyId cursor and burn Gemini quota reprocessing the
  // same mail. Atomic conditional update — only the caller that flips
  // syncingUntil from null/expired to a future deadline proceeds; the rest
  // bail. A stale deadline (a crashed run) is treated as unlocked.
  if (!opts?.bypassLock) {
    const acquired = await db.gmailConnection.updateMany({
      where: { userId, OR: [{ syncingUntil: null }, { syncingUntil: { lt: new Date() } }] },
      data: { syncingUntil: new Date(Date.now() + SYNC_LOCK_MS) },
    });
    if (acquired.count === 0) return { synced: 0, skipped: 0, failed: 0 };
  }

  try {
    return await runSync(gmail, userId, onProgress, opts);
  } finally {
    if (!opts?.bypassLock) {
      await db.gmailConnection.updateMany({ where: { userId }, data: { syncingUntil: null } }).catch(() => {});
    }
  }
}

async function runSync(
  gmail: NonNullable<Awaited<ReturnType<typeof getGmailClientForUser>>>,
  userId: string,
  onProgress?: ProgressCallback,
  opts?: SyncOptions,
): Promise<SyncResult> {
  const conn = await db.gmailConnection.findUnique({ where: { userId }, select: { historyId: true } });

  // Incremental fetch when we have a cursor — only what changed since
  // last check, instead of re-searching the whole rolling 7-day window on
  // every trigger. Falls back to the full search on any failure (most
  // commonly Gmail's own "historyId too old" error once the account's
  // history retention window has passed) or when forceFullScan is set, so
  // a stale/invalid cursor — or a gap the incremental path silently
  // missed — never just permanently loses new mail.
  let candidateIds: string[];
  // Only the history-based path sets this, from the exact response it
  // just queried — see listCandidatesViaHistory's doc comment for why this
  // must never be swapped for a separately-fetched "now".
  let nextHistoryId: string | null = null;
  let mode: SyncStats["mode"] = "search";

  // A dead refresh token (most commonly Google's 7-day Testing-mode expiry)
  // surfaces right here, on the first real Gmail API call of the run — it's
  // either dead from the start or it isn't. Caught once at this outer level
  // rather than threaded through every call site below.
  try {
    if (conn?.historyId && !opts?.forceFullScan) {
      try {
        const result = await listCandidatesViaHistory(gmail, conn.historyId);
        candidateIds = result.candidateIds;
        nextHistoryId = result.historyId;
        mode = "history";
      } catch (err) {
        if (isInvalidGrantError(err)) throw err; // bubble to the outer catch below — search would fail identically
        console.error(`[gmail-sync] history.list failed for user ${userId}, falling back to full search:`, err instanceof Error ? err.message : err);
        candidateIds = await listCandidatesViaSearch(gmail, searchQuery(opts?.lookbackDays), opts?.maxMessages);
      }
    } else {
      candidateIds = await listCandidatesViaSearch(gmail, searchQuery(opts?.lookbackDays), opts?.maxMessages);
    }
  } catch (err) {
    if (isInvalidGrantError(err)) {
      await db.gmailConnection.update({ where: { userId }, data: { needsReauth: true } });
      return { synced: 0, skipped: 0, failed: 0, error: "Gmail authorization expired. Reconnect Gmail to resume syncing." };
    }
    throw err;
  }

  // Advance the cursor for next time. The history-based path already has
  // the query-scoped historyId in hand (nextHistoryId) — use it directly
  // instead of a separate getProfile() call, which would ask "what's
  // current right now" (a later, different point in time than what was
  // actually just queried) and could silently step the cursor past a
  // message that arrived in between. getProfile() is only needed when
  // there's no query-scoped value at all (first-ever sync, the search
  // fallback path, or a forced full scan) — best-effort either way; a
  // failure here just means the next sync falls back to a full search
  // too, not a lost transaction.
  try {
    if (nextHistoryId) {
      await db.gmailConnection.update({ where: { userId }, data: { historyId: nextHistoryId } });
    } else {
      const profile = await gmail.users.getProfile({ userId: "me" });
      if (profile.data.historyId) {
        await db.gmailConnection.update({ where: { userId }, data: { historyId: profile.data.historyId } });
      }
    }
  } catch (err) {
    console.error(`[gmail-sync] failed to refresh historyId for user ${userId}:`, err instanceof Error ? err.message : err);
  }

  const userName = (await db.user.findUnique({ where: { id: userId }, select: { name: true } }))?.name ?? null;

  // The user's own sub-category names, most used first, so Gemini reuses them.
  const labelRows = await db.adHocItem.groupBy({
    by: ["subCategory"],
    where: { month: { userId }, subCategory: { not: null }, type: "EXPENSE" },
    _count: { _all: true },
    orderBy: { _count: { subCategory: "desc" } },
    take: 40,
  });
  const labels = labelRows.map(r => r.subCategory).filter((l): l is string => !!l);

  const cardRows = await db.creditCard.findMany({
    where: { userId, template: { isActive: true } },
    select: { id: true, templateId: true, bank: true, network: true, last4: true, template: { select: { name: true, statementDay: true, dueDateDay: true } } },
  });
  const cards = cardRows.map(c => ({ templateId: c.templateId, name: c.template.name, bank: c.bank, network: c.network, last4: c.last4 }));

  // Messages already inspected in a past sync — whether or not they turned
  // into a transaction — are skipped without ever re-fetching their body or
  // re-spending a Gemini call on them.
  const seen = await db.gmailSeenMessage.findMany({
    where: { userId, gmailMessageId: { in: candidateIds } },
    select: { gmailMessageId: true },
  });
  const seenIds = new Set(seen.map(s => s.gmailMessageId));
  const unseenIds = candidateIds.filter(id => !seenIds.has(id));

  let synced = 0;
  let skipped = candidateIds.length - unseenIds.length;
  let failed = 0;
  let processed = skipped;
  const total = candidateIds.length;
  const stats: SyncStats = {
    at: new Date().toISOString(), mode, candidates: total, alreadySeen: skipped,
    noText: 0, noAmount: 0, blocked: 0, notTransaction: 0, viaTemplate: 0, viaGemini: 0, parsed: 0, failed: 0,
  };
  const newlySynced: { merchant: string | null; bank: string; amount: number }[] = [];
  onProgress?.(processed, total);

  // Fire the "new transaction" push the moment the FIRST one is persisted,
  // not after the whole run finishes — a run with several emails (each a
  // multi-second Gemini call) otherwise sits silent for 20-40s. The final
  // summary push below carries the same tag, so it just updates this one
  // in place with the accurate count. Guard is best-effort: a race between
  // two concurrent finalize() calls at most sends two pushes on the same
  // tag, which collapse to one banner anyway.
  let earlyPushSent = false;
  async function maybePushFirst(tx: { merchant: string | null; bank: string; amount: number }): Promise<void> {
    if (earlyPushSent || opts?.suppressPush) return;
    earlyPushSent = true;
    try {
      await sendPushToUser(userId, {
        title: "New transaction detected",
        body: `₹${tx.amount.toLocaleString("en-IN")} at ${tx.merchant ?? tx.bank}`,
        url: "/imports",
        tag: GMAIL_SYNC_PUSH_TAG,
      });
    } catch (err) {
      console.error(`[gmail-sync] early push failed for user ${userId}:`, err instanceof Error ? err.message : err);
    }
  }

  // finalize() is shared by every extraction source (known template, solo
  // Gemini call, or a batched one) — resolves the INR amount, writes the
  // ParsedTransaction (or just marks seen for a confirmed non-transaction),
  // and updates sender reputation either way. Does not advance
  // processed/onProgress itself — callers do, since phase 1's inline path
  // and phase 2's deferred path advance at different points.
  async function finalize(c: CandidateInfo, extracted: ExtractedTransaction | null, reason?: "noAmount"): Promise<void> {
    if (!extracted) {
      await db.gmailSeenMessage.create({ data: { userId, gmailMessageId: c.id } });
      // An email with no amount at all is dropped for free (no Gemini call),
      // so it says nothing about whether this sender's next email is a real
      // alert. Only Gemini-judged non-transactions build the streak.
      if (reason === "noAmount") stats.noAmount++;
      else {
        stats.notTransaction++;
        await recordReputation(userId, c.senderEmail, false);
      }
      skipped++;
      return;
    }

    try {
      const paymentMethod = PAYMENT_METHOD_MAP[extracted.paymentMethod ?? "other"] ?? "OTHER";
      const transactionType = TRANSACTION_TYPE_MAP[extracted.transactionType ?? "debit"] ?? "DEBIT";
      // Gated on last4 being present, not on paymentMethod === "creditCard" —
      // Gemini's payment-method guess is a much softer signal than an exact
      // last4 match against a card the user actually configured (seen in the
      // wild: a genuine card refund misclassified paymentMethod "other",
      // silently discarding a last4 that would've matched Axis CC). last4
      // alone is still a real signal even when the LLM's own classification
      // of "how the money moved" is wrong or uncertain.
      const last4 = normalizeLast4(extracted.last4);
      const suggestedCcTemplateId = matchCard(
        { bank: extracted.bank, last4, isCardPayment: paymentMethod === "CREDIT_CARD" },
        cards,
      );
      const { amount, originalCurrency, originalAmount } = await resolveInrAmount(extracted);

      const emailReceivedAt = c.internalDate ? new Date(Number(c.internalDate)) : null;

      const row = await db.parsedTransaction.create({
        data: {
          userId,
          gmailMessageId: c.id,
          bank: extracted.bank ?? "Unknown",
          amount,
          originalCurrency,
          originalAmount,
          merchant: extracted.merchant,
          last4,
          date: extracted.date && !isNaN(Date.parse(extracted.date)) ? new Date(extracted.date) : (emailReceivedAt ?? new Date()),
          transactionTime: reconcileClockTime(extracted.transactionTime, extracted.date, emailReceivedAt),
          emailReceivedAt,
          rawSnippet: c.snippet ?? c.text.slice(0, 200),
          paymentMethod,
          transactionType,
          suggestedCcTemplateId,
          suggestedSubcategory: extracted.subcategory,
        },
      });
      // Only mark seen once the transaction is actually persisted — if the
      // write above throws, this is skipped and the catch block below
      // deliberately leaves it unseen so it's retried next sync, instead of
      // being silently and permanently lost.
      await db.gmailSeenMessage.create({ data: { userId, gmailMessageId: c.id } });
      await recordReputation(userId, c.senderEmail, true);
      if (await maybeAutoAdd(row, userName).catch(() => false)) stats.autoAdded = (stats.autoAdded ?? 0) + 1;
      synced++;
      stats.parsed++;
      const tx = { merchant: extracted.merchant, bank: extracted.bank ?? "Unknown", amount };
      newlySynced.push(tx);
      await maybePushFirst(tx);
    } catch (err) {
      failed++;
      console.error(`[gmail-sync] failed finalizing message ${c.id}:`, err instanceof Error ? err.message : err);
    }
  }

  // --- Phase 1: fetch + free local classification (concurrent, I/O-bound) ---
  // Every message either resolves right here (skipped, or extracted via a
  // known template with no Gemini involved) or lands in needsGemini for
  // phase 2.
  const needsGemini: CandidateInfo[] = [];

  async function fetchAndClassify(id: string): Promise<void> {
    try {
      const full = await gmail.users.messages.get({ userId: "me", id, format: "full" });
      const text = extractPlainText(full.data.payload ?? undefined) || full.data.snippet || "";
      if (!text) { stats.noText++; skipped++; processed++; onProgress?.(processed, total); return; }

      const candidate: CandidateInfo = {
        id,
        text,
        senderEmail: extractSenderEmail(full.data.payload?.headers ?? undefined),
        internalDate: full.data.internalDate,
        snippet: full.data.snippet,
      };

      const rep = candidate.senderEmail
        ? await db.gmailSenderReputation.findUnique({ where: { userId_senderEmail: { userId, senderEmail: candidate.senderEmail } } })
        : null;
      if (isReputationBlocked(rep, candidate.senderEmail)) {
        stats.blocked++;
        await db.gmailSeenMessage.create({ data: { userId, gmailMessageId: id } });
        // The probe check below is `totalSeen % PROBE_INTERVAL === 0` — if
        // this counter stopped advancing the moment a sender got blocked,
        // that check would freeze at whatever remainder it had when
        // blocking started and could never land on a multiple of the
        // interval again, silently turning "1-in-20 still gets checked"
        // into "blocked forever". Keeping it incrementing here is what
        // actually lets the probe eventually fire.
        await db.gmailSenderReputation.update({
          where: { userId_senderEmail: { userId, senderEmail: candidate.senderEmail! } },
          data: { totalSeen: { increment: 1 } },
        });
        skipped++;
        processed++;
        onProgress?.(processed, total);
        return;
      }

      // A "your statement is ready" email is not a transaction: its total
      // due becomes that card's confirmed bill.
      if (isStatementEmail(text)) {
        const bill = parseStatementEmail(text);
        const row = bill ? matchStatementCard(bill, cardRows) : null;
        const card = row ? cardRows.find(c => c.id === row.id) : undefined;
        if (bill && card) {
          await confirmStatementFromEmail(
            { id: card.id, userId, statementDay: card.template.statementDay, dueDateDay: card.template.dueDateDay },
            bill,
            candidate.internalDate ? new Date(Number(candidate.internalDate)) : new Date(),
          );
          stats.statements = (stats.statements ?? 0) + 1;
        }
        await db.gmailSeenMessage.create({ data: { userId, gmailMessageId: id } });
        skipped++;
        processed++;
        onProgress?.(processed, total);
        return;
      }

      if (!hasAmountSignal(text)) {
        await finalize(candidate, null, "noAmount");
        processed++;
        onProgress?.(processed, total);
        return;
      }

      const templateResult = tryKnownTemplate(text);
      if (templateResult) {
        stats.viaTemplate++;
        await finalize(candidate, templateResult);
        processed++;
        onProgress?.(processed, total);
        return;
      }

      needsGemini.push(candidate);
      // processed/onProgress advance in phase 2 for these — not done yet.
    } catch (err) {
      failed++;
      processed++;
      onProgress?.(processed, total);
      console.error(`[gmail-sync] fetch/classify failed on message ${id}:`, err instanceof Error ? err.message : err);
    }
  }

  await runPool(unseenIds, CONCURRENCY, fetchAndClassify);

  // --- Phase 2: Gemini for whatever phase 1 couldn't resolve for free.
  // A run with exactly one candidate just calls the single-email path,
  // unchanged from before — batching only kicks in when there's genuinely
  // more than one already-fetched candidate in hand, so it never delays a
  // lone new transaction waiting to accumulate a batch. ---
  // Once Gemini says the quota is gone, every further call this run would
  // fail the same way. The remaining emails stay unseen and are retried by
  // the next run (push, manual sync or the daily cron).
  let quotaHit = false;
  function onGeminiError(err: unknown): void {
    if (isQuotaError(err)) quotaHit = true;
  }

  async function classifyIndividually(c: CandidateInfo): Promise<void> {
    if (quotaHit) return;
    let extracted: ExtractedTransaction | null = null;
    try {
      const { result, usage } = await extractTransaction(c.text, labels);
      extracted = result;
      if (usage) await logGeminiCall(userId, { model: MODEL, batchSize: 1, ...usage });
    } catch (err) {
      onGeminiError(err);
      if (!quotaHit) failed++;
      processed++;
      onProgress?.(processed, total);
      console.error(`[gmail-sync] Gemini extraction failed on message ${c.id}:`, err instanceof Error ? err.message : err);
      return;
    }
    await finalize(c, extracted);
    processed++;
    onProgress?.(processed, total);
  }

  stats.viaGemini = needsGemini.length;
  if (needsGemini.length === 1) {
    await classifyIndividually(needsGemini[0]);
  } else if (needsGemini.length > 1) {
    for (let i = 0; i < needsGemini.length && !quotaHit; i += MAX_BATCH_SIZE) {
      const chunk = needsGemini.slice(i, i + MAX_BATCH_SIZE);
      let results: (ExtractedTransaction | null)[] | null = null;
      try {
        const batchResponse = await extractTransactionsBatch(chunk.map(c => c.text), labels);
        results = batchResponse.results;
        if (batchResponse.usage) await logGeminiCall(userId, { model: MODEL, batchSize: chunk.length, ...batchResponse.usage });
      } catch (err) {
        // A malformed response or length mismatch falls back to individual
        // calls for this chunk. A quota error does not (it would just fail
        // 8 more times).
        onGeminiError(err);
        console.error(`[gmail-sync] batch extraction failed:`, err instanceof Error ? err.message : err);
      }

      if (results) {
        for (let j = 0; j < chunk.length; j++) {
          await finalize(chunk[j], results[j]);
          processed++;
          onProgress?.(processed, total);
        }
      } else {
        for (const c of chunk) await classifyIndividually(c);
      }
    }
  }
  if (quotaHit) {
    stats.quotaHit = true;
    console.error(`[gmail-sync] Gemini quota exhausted for user ${userId}; remaining emails wait for the next run`);
  }

  // Reaching here means the token worked end to end — self-healing in case
  // needsReauth was ever set incorrectly, or a later reconnect raced ahead
  // of some other update.
  stats.failed = failed;
  await db.gmailConnection.update({ where: { userId }, data: { lastSyncAt: new Date(), needsReauth: false, lastSyncStats: stats } });

  // One summary notification per sync run, not one per transaction — a
  // single real-world purchase can show up as several separate bank
  // emails (seen firsthand: one charge, three alert emails), which would
  // otherwise fire a burst of near-identical notifications. Skipped when
  // the early push already covered a lone transaction — re-sending an
  // identical payload is just a second delivery for no new information.
  if (newlySynced.length > 0 && !opts?.suppressPush && !(earlyPushSent && newlySynced.length === 1)) {
    // Same tag every time — reviewing some (but not all) of a batch from
    // one device sends an updated count that replaces this in place on
    // every OTHER device too, instead of leaving a stale count sitting
    // there (see gmail/parsed/[id]/route.ts, which re-sends on this tag
    // after every review action).
    const payload = newlySynced.length === 1
      ? {
          title: "New transaction detected",
          body: `₹${newlySynced[0].amount.toLocaleString("en-IN")} at ${newlySynced[0].merchant ?? newlySynced[0].bank}`,
          url: "/imports",
          tag: GMAIL_SYNC_PUSH_TAG,
        }
      : {
          title: "New transactions synced",
          body: `${newlySynced.length} new transactions synced`,
          url: "/imports",
          tag: GMAIL_SYNC_PUSH_TAG,
        };
    try {
      await sendPushToUser(userId, payload);
    } catch (err) {
      console.error(`[gmail-sync] push notification failed for user ${userId}:`, err instanceof Error ? err.message : err);
    }
  }

  return { synced, skipped, failed };
}

// Called after every individual review action (approve/settle/reject —
// see api/gmail/parsed/[id]/route.ts) so the gmail-sync notification stays
// truthful across every device the user has, not just the one they
// reviewed from. Same tag as the original sync notification: an updated
// count REPLACES it in place; hitting zero CLOSES it instead of leaving a
// stale "3 new transactions" banner sitting on a phone the review never
// touched.
const REVIEW_PUSH_DEBOUNCE_MS = 20_000;

export async function notifyReviewProgress(userId: string): Promise<void> {
  try {
    const remaining = await db.parsedTransaction.count({ where: { userId, status: "PENDING" } });
    if (remaining === 0) {
      // The "all clear" close always fires — it's the signal that matters
      // on any other device still showing a stale count.
      await closePushForUser(userId, GMAIL_SYNC_PUSH_TAG, "/imports");
      return;
    }
    // Debounce the intermediate "N still need review" refresh: reviewing a
    // batch one at a time otherwise sends one push per tap. The tag keeps
    // it to one banner, but each send is still a delivery Apple can throttle.
    const conn = await db.gmailConnection.findUnique({ where: { userId }, select: { lastReviewPushAt: true } });
    if (conn?.lastReviewPushAt && Date.now() - conn.lastReviewPushAt.getTime() < REVIEW_PUSH_DEBOUNCE_MS) return;
    await db.gmailConnection.updateMany({ where: { userId }, data: { lastReviewPushAt: new Date() } });
    await sendPushToUser(userId, {
      title: remaining === 1 ? "1 transaction still needs review" : `${remaining} transactions still need review`,
      body: "Tap to review",
      url: "/imports",
      tag: GMAIL_SYNC_PUSH_TAG,
    });
  } catch (err) {
    console.error(`[gmail-sync] review-progress push failed for user ${userId}:`, err instanceof Error ? err.message : err);
  }
}
