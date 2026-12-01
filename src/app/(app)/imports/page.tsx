import { getSession } from "@/lib/get-session";
import { db } from "@/lib/db";
import { redirect } from "next/navigation";
import { ImportsClient } from "@/components/imports/imports-client";
import { findExistingMatches, findParsedTransactionDuplicates } from "@/lib/gmail/dedupe";
import { findEntryMatches } from "@/lib/gmail/entry-match";
import { importHint } from "@/lib/gmail/hints";
import { recallMerchantCategories, normalizeMerchantKey } from "@/lib/merchant-memory";

export default async function ImportsPage() {
  const session = await getSession();
  if (!session?.user?.id) redirect("/login");
  const userId = session.user.id;

  const [user, gmailConnection, ccTemplates, customCategories, subCategorySuggestions, pending] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { gmailSyncStatus: true, name: true } }),
    db.gmailConnection.findUnique({ where: { userId } }),
    db.lineItemTemplate.findMany({
      where: { userId, category: "CREDIT_CARD", isActive: true },
      select: { id: true, name: true, creditCard: { select: { last4: true } } },
      orderBy: { sortOrder: "asc" },
    }),
    db.customCategory.findMany({
      where: { userId },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    db.adHocItem.findMany({
      where: { month: { userId }, subCategory: { not: null } },
      select: { category: true, customCategoryId: true, subCategory: true },
      distinct: ["category", "customCategoryId", "subCategory"],
      orderBy: { date: "desc" },
    }),
    db.parsedTransaction.findMany({
      where: { userId, status: "PENDING" },
      orderBy: { date: "desc" },
    }),
  ]);
  const autoAdded = await db.parsedTransaction.findMany({
    where: { userId, status: "APPROVED", autoAddedAt: { gte: weekAgo() } },
    select: { id: true, merchant: true, bank: true, amount: true, date: true },
    orderBy: { autoAddedAt: "desc" },
    take: 30,
  });

  // Independent lookups, run together.
  const [matches, entryMatches, merchantMemory] = await Promise.all([
    findExistingMatches(userId, pending.map(p => ({ id: p.id, date: p.date, amount: p.amount, merchant: p.merchant }))),
    findEntryMatches(userId, pending.map(p => ({ id: p.id, date: p.date, amount: p.amount, merchant: p.merchant, bank: p.bank, paymentMethod: p.paymentMethod, last4: p.last4 }))),
    recallMerchantCategories(userId, pending.map(p => p.merchant ?? p.bank)),
  ]);
  const dupes = findParsedTransactionDuplicates(
    pending.map(p => ({ id: p.id, date: p.date, amount: p.amount, last4: p.last4, merchant: p.merchant, bank: p.bank, createdAt: p.createdAt })),
  );

  // Learned category per merchant, from past corrections in this same
  // review flow (see src/lib/merchant-memory.ts) — resolved to a name here
  // since the client picker matches custom categories by name, not id.
  const customCategoryNameById = new Map(customCategories.map(c => [c.id, c.name]));

  const gmail = {
    connected: !!gmailConnection,
    syncStatus: user?.gmailSyncStatus ?? "NONE",
    connectedEmail: gmailConnection?.email ?? null,
    lastSyncAt: gmailConnection?.lastSyncAt?.toISOString() ?? null,
    needsReauth: gmailConnection?.needsReauth ?? false,
    connectedAt: gmailConnection?.connectedAt?.toISOString() ?? null,
    quotaHit: !!(gmailConnection?.lastSyncStats as { quotaHit?: boolean } | null)?.quotaHit,
    ccCards: ccTemplates.map(t => ({ templateId: t.id, name: t.name, last4: t.creditCard?.last4 ?? null })),
    customCategories,
    subCategorySuggestions,
    autoAdded: autoAdded.map(a => ({ id: a.id, name: a.merchant ?? a.bank, amount: a.amount, date: a.date.toISOString() })),
    pending: pending.map(p => ({
      id: p.id,
      bank: p.bank,
      amount: p.amount,
      originalCurrency: p.originalCurrency,
      originalAmount: p.originalAmount,
      merchant: p.merchant,
      last4: p.last4,
      date: p.date.toISOString(),
      transactionTime: p.transactionTime,
      emailReceivedAt: p.emailReceivedAt?.toISOString() ?? null,
      rawSnippet: p.rawSnippet,
      paymentMethod: p.paymentMethod,
      transactionType: p.transactionType,
      suggestedCcTemplateId: p.suggestedCcTemplateId,
      suggestedSubcategory: p.suggestedSubcategory,
      possibleMatch: matches.get(p.id) ?? dupes.get(p.id) ?? null,
      matchedEntry: entryMatches.get(p.id) ?? null,
      hint: importHint(p, user?.name ?? null),
      learnedCategory: (() => {
        const key = p.merchant ?? p.bank;
        const memory = key ? merchantMemory.get(normalizeMerchantKey(key)) : undefined;
        if (!memory) return null;
        return {
          category: memory.customCategoryId ? null : memory.category,
          customCategoryName: memory.customCategoryId ? customCategoryNameById.get(memory.customCategoryId) ?? null : null,
          subCategory: memory.subCategory,
        };
      })(),
    })),
  };

  return <ImportsClient gmail={JSON.parse(JSON.stringify(gmail))} />;
}

// A week back from now (outside the component, so render stays pure).
function weekAgo(): Date {
  return new Date(new Date().getTime() - 7 * 86_400_000);
}
