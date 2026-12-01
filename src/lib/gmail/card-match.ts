import { tokenOverlapScore } from "./text-similarity";

export type MatchableCard = {
  templateId: string;
  name: string;
  bank: string | null;
  network: string | null;
  last4: string | null;
};

// Jaccard-style overlap between the extracted bank name and a card's
// name+bank text — good enough to tell "Axis Bank" apart from "HDFC Bank"
// without a fuzzy-matching dependency.
function similarity(a: string, b: string): number {
  return tokenOverlapScore(a, b, { mode: "jaccard" });
}

const SIMILARITY_THRESHOLD = 0.3;

// Picks the most likely CreditCard template for a Gmail-extracted
// transaction. `CreditCard.bank`/`network` are optional fields most users
// leave blank, so name+bank similarity (against the card's actual display
// name, which the user does fill in) is the primary signal, not the bank
// field alone.
// A last4 that matches none of the user's cards returns null on purpose:
// that is a card the app does not know yet, and the review screen offers to
// add it rather than filing the charge under the wrong card by bank name.
// Bank-name similarity is only a fallback for card spends with no last4.
export function matchCard(
  extracted: { bank: string | null; last4: string | null; isCardPayment: boolean },
  cards: MatchableCard[],
): string | null {
  if (cards.length === 0) return null;

  if (extracted.last4) {
    const exact = cards.find(c => c.last4 && c.last4 === extracted.last4);
    return exact?.templateId ?? null;
  }
  if (!extracted.isCardPayment) return null;
  if (cards.length === 1) return cards[0].templateId;

  if (extracted.bank) {
    let best: { templateId: string; score: number } | null = null;
    for (const c of cards) {
      const text = `${c.name} ${c.bank ?? ""} ${c.network ?? ""}`;
      const score = similarity(extracted.bank, text);
      if (!best || score > best.score) best = { templateId: c.templateId, score };
    }
    if (best && best.score >= SIMILARITY_THRESHOLD) return best.templateId;
  }

  return null;
}

// Banks print masked numbers in many shapes ("XX0335", "70335", "602").
// Keep the last four digits, or nothing if there are fewer than four.
export function normalizeLast4(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}
