import { db } from "@/lib/db";
import type { Category } from "@/generated/prisma/client";

export interface MerchantCategoryChoice {
  category: Category | null;
  customCategoryId: string | null;
  subCategory: string | null;
}

// Bank/UPI merchant strings truncate and format inconsistently across email
// types for the same real-world payee ("Toops" vs "TOOPS COFFEE") — this is
// deliberately loose (lowercase, trim, collapse whitespace) rather than an
// exact key, so recall's prefix fallback below has a chance of matching.
export function normalizeMerchantKey(name: string): string {
  return name.toLowerCase().trim().replace(/\s+/g, " ");
}

// Remembers the category/sub-category a user picked for a merchant, so the
// next Gmail-sync suggestion for the same payee starts from that instead of
// Gemini's freeform guess. Last correction wins — no scoring, no decay.
export async function rememberMerchantCategory(
  userId: string,
  merchantRaw: string,
  choice: MerchantCategoryChoice,
): Promise<void> {
  const merchantKey = normalizeMerchantKey(merchantRaw);
  if (!merchantKey) return;
  await db.merchantCategoryMemory.upsert({
    where: { userId_merchantKey: { userId, merchantKey } },
    create: { userId, merchantKey, ...choice },
    update: choice,
  });
}

// Batched recall for a list of merchant strings (one query instead of one
// per pending item). Exact match first; falls back to a prefix match in
// either direction (min 4 chars, so short/generic keys don't collide) to
// absorb the truncation noted above.
export async function recallMerchantCategories(
  userId: string,
  merchantRaws: (string | null)[],
): Promise<Map<string, MerchantCategoryChoice>> {
  const keys = [...new Set(merchantRaws.filter((m): m is string => !!m).map(normalizeMerchantKey).filter(Boolean))];
  if (keys.length === 0) return new Map();

  const [memories, history] = await Promise.all([
    db.merchantCategoryMemory.findMany({ where: { userId } }),
    // Everything the user categorised by hand or by review, newest first,
    // as a fallback for merchants never reviewed through Sync before.
    db.adHocItem.findMany({
      where: { month: { userId }, type: "EXPENSE", subCategory: { not: null }, date: { gte: new Date(Date.now() - 365 * 86_400_000) } },
      select: { name: true, category: true, customCategoryId: true, subCategory: true },
      orderBy: { date: "desc" },
      take: 2000,
    }),
  ]);
  const historyByKey = new Map<string, MerchantCategoryChoice>();
  for (const h of history) {
    const k = normalizeMerchantKey(h.name);
    if (k && !historyByKey.has(k)) historyByKey.set(k, { category: h.category, customCategoryId: h.customCategoryId, subCategory: h.subCategory });
  }
  const sources: Map<string, MerchantCategoryChoice>[] = [
    new Map(memories.map(m => [m.merchantKey, { category: m.category, customCategoryId: m.customCategoryId, subCategory: m.subCategory }])),
    historyByKey,
  ];

  const result = new Map<string, MerchantCategoryChoice>();
  for (const key of keys) {
    for (const source of sources) {
      const hit = findMerchant(key, source);
      if (hit) { result.set(key, hit); break; }
    }
  }
  return result;
}

// Exact key, then one name being a prefix of the other ("astralis co" vs
// "astralis coffee wo"), then the same leading brand word ("blinkit" vs
// "blinkit commerce"). Brand words under 5 letters are too generic to trust.
function findMerchant(key: string, source: Map<string, MerchantCategoryChoice>): MerchantCategoryChoice | undefined {
  const exact = source.get(key);
  if (exact) return exact;
  for (const [k, v] of source) {
    const shorter = k.length < key.length ? k : key;
    if (shorter.length >= 4 && (key.startsWith(k) || k.startsWith(key))) return v;
  }
  const brand = key.split(" ")[0];
  if (brand.length < 5) return undefined;
  for (const [k, v] of source) if (k.split(" ")[0] === brand) return v;
  return undefined;
}
