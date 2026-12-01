import { db } from "@/lib/db";
import { reviewParsedTransaction } from "./review";
import { looksLikeOwnTransfer } from "./hints";

// Auto-add for repeat merchants: once the user has filed a merchant the
// same way three times in a row (same category, sub-category and card),
// the next small spend from it is added without waiting in review. Never
// for credits, amounts over the cap, an unknown card, a possible
// duplicate, or a transfer to the user's own account. Every auto-added
// item is listed on /imports with Undo.
const NEEDED = 3;
const MAX_AMOUNT = 5000;
const IST_OFFSET_MS = 5.5 * 3_600_000;
const istDay = (d: Date) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

type Parsed = {
  id: string; userId: string; merchant: string | null; amount: number; date: Date;
  transactionType: string; paymentMethod: string; suggestedCcTemplateId: string | null; last4: string | null;
};

export async function maybeAutoAdd(p: Parsed, userName: string | null): Promise<boolean> {
  if (p.transactionType !== "DEBIT" || p.amount > MAX_AMOUNT || !p.merchant) return false;
  const isCard = p.paymentMethod === "CREDIT_CARD";
  if (isCard && !p.suggestedCcTemplateId) return false;
  if (looksLikeOwnTransfer(p.merchant, userName)) return false;

  const recent = await db.adHocItem.findMany({
    where: { month: { userId: p.userId }, type: "EXPENSE", isCredit: false, name: { equals: p.merchant, mode: "insensitive" } },
    select: { category: true, customCategory: true, subCategory: true, ccTemplateId: true },
    orderBy: { date: "desc" },
    take: NEEDED,
  });
  if (recent.length < NEEDED) return false;
  const first = recent[0];
  const same = recent.every(r => r.category === first.category && r.customCategory === first.customCategory
    && r.subCategory === first.subCategory && r.ccTemplateId === first.ccTemplateId);
  if (!same) return false;
  // The card must agree with this alert: past entries on card X, this one on card X.
  if ((first.ccTemplateId ?? null) !== (isCard ? p.suggestedCcTemplateId : null)) return false;

  // Possible duplicate: anything else with this amount on the same day.
  const dayStart = new Date(`${istDay(p.date)}T00:00:00+05:30`);
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const [sameDayEntries, sameDayImports] = await Promise.all([
    db.adHocItem.count({ where: { month: { userId: p.userId }, amount: { gte: p.amount - 0.5, lte: p.amount + 0.5 }, date: { gte: new Date(dayStart.getTime() - 86_400_000), lt: dayEnd } } }),
    db.parsedTransaction.count({ where: { userId: p.userId, id: { not: p.id }, status: { not: "REJECTED" }, amount: { gte: p.amount - 0.5, lte: p.amount + 0.5 }, date: { gte: new Date(dayStart.getTime() - 86_400_000), lt: dayEnd } } }),
  ]);
  if (sameDayEntries + sameDayImports > 0) return false;

  const r = await reviewParsedTransaction(p.userId, p.id, {
    action: "approve",
    ...(first.ccTemplateId ? { ccTemplateId: first.ccTemplateId } : {}),
    ...(first.category ? { category: first.category } : {}),
    ...(first.customCategory ? { customCategory: first.customCategory } : {}),
    ...(first.subCategory ? { subCategory: first.subCategory } : {}),
  });
  if (r.status !== 200) return false;
  const itemId = (r.json.item as { id?: string } | null)?.id ?? null;
  await db.parsedTransaction.update({ where: { id: p.id }, data: { autoAddedAt: new Date(), adHocItemId: itemId } });
  return true;
}
