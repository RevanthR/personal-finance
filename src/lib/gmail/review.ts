import { db } from "@/lib/db";
import { monthYearOf } from "@/lib/utils";
import type { z } from "zod";
import type { ParsedTransactionPatchSchema } from "@/lib/validation";
import { recordCardPayment } from "@/lib/cards-db";
import { findDuplicatePayment } from "@/lib/card-ledger";
import { recordEntryCashDelta } from "@/lib/cash-payment";
import { syncBillViaCardCharge } from "@/lib/bill-via-card";
import { resolveCustomCategory } from "@/lib/custom-category";
import { resolveSubCategory } from "@/lib/sub-category";
import { rememberMerchantCategory } from "@/lib/merchant-memory";
import { computePaymentUpdate } from "@/lib/entry-payment";
import { notifyReviewProgress } from "./sync";
import { closePushForUser, PAYMENT_REMINDER_PUSH_TAG } from "@/lib/push";
import type { Category } from "@/generated/prisma/client";

export type ReviewAction = z.infer<typeof ParsedTransactionPatchSchema>;
export type ReviewResult = { status: number; json: Record<string, unknown> };

// Approve (creates the real AdHocItem, same as the manual ad-hoc dialog),
// settle (pays down an existing recurring entry, or a card's open
// statement, instead of creating a new expense; see entry-match.ts), or
// reject one pending review-queue row. Shared by PATCH
// /api/gmail/parsed/[id] and bulk review scripts, so both apply the same
// rules.
export async function reviewParsedTransaction(
  userId: string,
  id: string,
  body: ReviewAction,
  // The API route passes next/server's after(), so the push notification
  // and merchant memory run once the response is sent. Scripts omit it.
  defer?: (fn: () => Promise<unknown>) => void,
): Promise<ReviewResult> {
  const later = (fn: () => Promise<unknown>): Promise<unknown> => {
    if (defer) { defer(fn); return Promise.resolve(); }
    return fn();
  };
  const existing = await db.parsedTransaction.findFirst({
    where: { id, userId, status: "PENDING" },
  });
  if (!existing) return { status: 404, json: { error: "Not found" } };

  if (body.action === "reject") {
    const item = await db.parsedTransaction.update({ where: { id }, data: { status: "REJECTED" } });
    await later(() => notifyReviewProgress(userId));
    return { status: 200, json: { item } };
  }

  if (body.action === "settle") {
    const settleAmount = body.amount ?? existing.amount;

    // Card bill payment: mark the card's most recently closed CardStatement
    // paid (the same target as the manual /cards Pay button), not a
    // MonthlyEntry, cards don't have those any more (src/lib/cards.ts).
    if (body.cardId) {
      const result = await recordCardPayment(userId, body.cardId, { kind: "amount", amount: settleAmount, date: existing.date });
      if (!result.ok) return { status: 400, json: { error: result.error } };
      await db.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });

      await later(() => notifyReviewProgress(userId));
      await later(() => closePushForUser(userId, PAYMENT_REMINDER_PUSH_TAG, "/dashboard").catch(() => {}));
      return { status: 200, json: { item: null, updatedEntry: null } };
    }

    if (!body.entryId) return { status: 400, json: { error: "Missing entryId" } };

    const entry = await db.monthlyEntry.findFirst({
      where: { id: body.entryId, month: { userId } },
      select: {
        id: true, templateId: true, amount: true, cashbackAmount: true, paidAmount: true, isPaid: true,
        paidViaCardTemplateId: true,
        template: { select: { name: true, category: true } },
        month: { select: { id: true, month: true, year: true } },
      },
    });
    if (!entry) return { status: 404, json: { error: "Entry not found" } };

    const updatedEntry = await db.$transaction(async (tx) => {
      const netAmount = entry.amount - (entry.cashbackAmount ?? 0);
      // Accumulate onto whatever's already been paid this month, two
      // partial payments toward the same bill (a part-payment now, the rest
      // later) both need to count, not overwrite each other.
      const newPaidAmount = (entry.paidAmount ?? 0) + settleAmount;
      const updatedEntry = await tx.monthlyEntry.update({
        where: { id: entry.id },
        data: computePaymentUpdate(netAmount, newPaidAmount),
      });
      await recordEntryCashDelta(
        tx, userId, entry.id,
        { amount: entry.amount, cashbackAmount: entry.cashbackAmount, isPaid: entry.isPaid, paidAmount: entry.paidAmount, paidViaCardTemplateId: entry.paidViaCardTemplateId },
        { amount: updatedEntry.amount, cashbackAmount: updatedEntry.cashbackAmount, isPaid: updatedEntry.isPaid, paidAmount: updatedEntry.paidAmount, paidViaCardTemplateId: updatedEntry.paidViaCardTemplateId },
      );
      // A bank transaction settled this bill, so it wasn't paid via a card , 
      // drop any stale via-card charge (see bill-via-card.ts).
      await syncBillViaCardCharge(tx, {
        userId, entryId: entry.id, monthId: entry.month.id,
        name: entry.template.name, category: entry.template.category,
        netAmount,
        cardTemplateId: updatedEntry.paidViaCardTemplateId,
      });
      await tx.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
      return updatedEntry;
    });

    await later(() => notifyReviewProgress(userId));
    // Same reasoning as the manual pay dialog, settling a bill via a
    // matched Gmail transaction is still "you paid something", so the
    // payment-due reminder banner is just as stale on every device.
    if (updatedEntry.isPaid && !entry.isPaid) {
      await later(() => closePushForUser(userId, PAYMENT_REMINDER_PUSH_TAG, "/dashboard").catch(() => {}));
    }
    return { status: 200, json: { item: null, updatedEntry } };
  }

  const finalAmount = body.amount ?? existing.amount;
  const finalDate = body.date ? new Date(body.date) : existing.date;
  const finalName = body.merchant ?? existing.merchant ?? existing.bank;

  const { month, year } = monthYearOf(finalDate);
  const monthRow = await db.month.findFirst({ where: { userId, month, year } });
  if (!monthRow) {
    return { status: 400, json: { error: `Open ${month}/${year} in the app first, then approve this` } };
  }

  // Payment method is whatever the user confirmed in the review form
  // (defaulting to Gmail's guess, but overridable there), not blindly
  // trusted from the parsed email, since a misclassified UPI-vs-card charge
  // has to be correctable before it hits card statement math.
  const ccTemplateId = body.ccTemplateId || null;
  const isCC = !!ccTemplateId;

  // Reject a foreign/bad ccTemplateId outright instead of letting it persist
  // on the AdHocItem row unverified.
  if (ccTemplateId) {
    const ccTemplate = await db.lineItemTemplate.findFirst({
      where: { id: ccTemplateId, userId, category: "CREDIT_CARD" },
      select: { id: true },
    });
    if (!ccTemplate) return { status: 400, json: { error: "Invalid card" } };
  }
  // A "credit"/"refund" email is money coming back, not a spend, every
  // transaction used to get filed as type: EXPENSE regardless, which
  // logged a refund as if it were a new charge.
  const isIncome = existing.transactionType === "CREDIT" || existing.transactionType === "REFUND";

  // Every terminal branch below writes an AdHocItem and marks the
  // ParsedTransaction APPROVED together, inside one transaction, separate
  // calls could create the expense while leaving the review-queue row stuck
  // PENDING, or vice versa. A CC charge is just an AdHocItem tagged with
  // ccTemplateId; the card's bill is derived from those (src/lib/cards.ts).
  if (isCC) {
    if (isIncome) {
      // Two different things both show up as "isCC && isIncome": a merchant
      // refund on a past card purchase (paymentMethod CREDIT_CARD, see the
      // payment-method guidance in extract.ts), and money paid TOWARD the
      // card's own bill from an external source, bank transfer/UPI/autopay
      // (paymentMethod OTHER/UPI/DEBIT_CARD alongside a card selected here
      //, same convention the indusind-bill-payment known-template already
      // relies on). A merchant refund is still meaningfully "spend, just
      // reversed" and keeps a category. A bill payment isn't spending in
      // any category at all, it's a transfer, so it gets no category and
      // is flagged isCardRepayment so the UI can exclude it from category
      // totals and the Daily Spend breakdown entirely instead of just
      // netting it to zero there.
      const isCardRepayment = existing.paymentMethod !== "CREDIT_CARD";

      // A bill payment already recorded with the Pay button (same card,
      // about the same amount, within 3 days) is the same payment: mark this
      // import done without adding it twice.
      if (isCardRepayment) {
        const linked = await db.creditCard.findFirst({ where: { templateId: ccTemplateId!, userId }, select: { id: true } });
        const payments = await db.adHocItem.findMany({
          where: { ccTemplateId: ccTemplateId!, isCardRepayment: true, month: { userId } },
          select: { date: true, amount: true },
        });
        if (linked && findDuplicatePayment(payments, { date: finalDate, amount: finalAmount })) {
          await db.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
          await later(() => notifyReviewProgress(userId));
          return { status: 200, json: { item: null, updatedEntry: null, duplicateOf: "payment" } };
        }
      }

      // Either way it's a real row (isCredit: true). The card passbook
      // (src/lib/card-ledger.ts) nets a refund out of the cycle it
      // lands in, and applies a repayment to the statement it pays.
      const customCat = !isCardRepayment && body.customCategory ? await resolveCustomCategory(userId, body.customCategory) : null;
      const resolvedCategory = isCardRepayment
        ? null
        : ((customCat ? "MISCELLANEOUS" : (body.category as Category | undefined)) ?? "MISCELLANEOUS");
      const subCategory = !isCardRepayment && body.subCategory
        ? await resolveSubCategory(userId, { category: resolvedCategory, customCategoryId: customCat?.id ?? null }, body.subCategory)
        : null;

      const item = await db.$transaction(async (tx) => {
        const item = await tx.adHocItem.create({
          data: {
            monthId: monthRow.id,
            name: finalName,
            amount: finalAmount,
            type: "EXPENSE",
            category: resolvedCategory,
            customCategory: customCat?.name ?? null,
            customCategoryId: customCat?.id ?? null,
            subCategory,
            ccTemplateId,
            isCredit: true,
            isCardRepayment,
            date: finalDate,
            notes: isCardRepayment ? "Card repayment imported from Gmail" : "Refund/credit imported from Gmail",
          },
        });
        await tx.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
        return item;
      });
      await later(() => notifyReviewProgress(userId));
      return { status: 200, json: { item, updatedEntry: null } };
    }

    const customCat = body.customCategory ? await resolveCustomCategory(userId, body.customCategory) : null;
    const resolvedCategory = (customCat ? "MISCELLANEOUS" : (body.category as Category | undefined)) ?? "MISCELLANEOUS";
    const subCategory = body.subCategory
      ? await resolveSubCategory(userId, { category: resolvedCategory, customCategoryId: customCat?.id ?? null }, body.subCategory)
      : null;

    const item = await db.$transaction(async (tx) => {
      const item = await tx.adHocItem.create({
        data: {
          monthId: monthRow.id,
          name: finalName,
          amount: finalAmount,
          type: "EXPENSE",
          category: resolvedCategory,
          customCategory: customCat?.name ?? null,
          customCategoryId: customCat?.id ?? null,
          subCategory,
          ccTemplateId,
          date: finalDate,
          notes: "Imported from Gmail",
        },
      });
      await tx.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
      return item;
    });
    await later(() => rememberMerchantCategory(userId, finalName, { category: resolvedCategory, customCategoryId: customCat?.id ?? null, subCategory }));
    await later(() => notifyReviewProgress(userId));

    return { status: 200, json: { item, updatedEntry: null } };
  }

  // Cash/UPI/debit, a plain ad-hoc item, no CC statement math.
  if (isIncome) {
    const item = await db.$transaction(async (tx) => {
      const item = await tx.adHocItem.create({
        data: {
          monthId: monthRow.id,
          name: finalName,
          amount: finalAmount,
          type: "INCOME",
          category: "OTHER_INCOME",
          date: finalDate,
          notes: "Imported from Gmail",
        },
      });
      await tx.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
      return item;
    });
    await later(() => notifyReviewProgress(userId));
    return { status: 200, json: { item, updatedEntry: null } };
  }

  const customCat = body.customCategory ? await resolveCustomCategory(userId, body.customCategory) : null;
  const resolvedCategory = (customCat ? "MISCELLANEOUS" : (body.category as Category | undefined)) ?? "MISCELLANEOUS";
  const subCategory = body.subCategory
    ? await resolveSubCategory(userId, { category: resolvedCategory, customCategoryId: customCat?.id ?? null }, body.subCategory)
    : null;

  const item = await db.$transaction(async (tx) => {
    const item = await tx.adHocItem.create({
      data: {
        monthId: monthRow.id,
        name: finalName,
        amount: finalAmount,
        type: "EXPENSE",
        category: resolvedCategory,
        customCategory: customCat?.name ?? null,
        customCategoryId: customCat?.id ?? null,
        subCategory,
        date: finalDate,
        notes: "Imported from Gmail",
      },
    });
    await tx.parsedTransaction.update({ where: { id }, data: { status: "APPROVED" } });
    return item;
  });
  await later(() => rememberMerchantCategory(userId, finalName, { category: resolvedCategory, customCategoryId: customCat?.id ?? null, subCategory }));
  await later(() => notifyReviewProgress(userId));

  return { status: 200, json: { item, updatedEntry: null } };
}
