import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireApiUser } from "@/lib/api-auth";
import { validate } from "@/lib/validation";
import { monthYearOf } from "@/lib/utils";
import { getCardsOverview } from "@/lib/cards-db";
import { reviewParsedTransaction } from "@/lib/gmail/review";

// Check a card bill: the bank's confirmed total next to what the app has
// logged for that cycle, every charge in it, and card alerts that were
// rejected in Sync (often the reason the app's total is short). The user
// fixes the side that is wrong: move or remove a charge, add a rejected
// alert back, or record the gap as bank charges.

type Ctx = { params: Promise<{ cardId: string }> };

async function loadCard(userId: string, cardId: string) {
  return db.creditCard.findFirst({
    where: { id: cardId, userId },
    select: { id: true, templateId: true, last4: true, template: { select: { statementDay: true } } },
  });
}

// GET ?statementDate=YYYY-MM-DD (defaults to the latest bank bill)
export async function GET(req: NextRequest, { params }: Ctx) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  const { cardId } = await params;
  const card = await loadCard(me.id, cardId);
  const overview = (await getCardsOverview(me.id)).find(c => c.cardId === cardId);
  if (!card || !overview) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const wanted = req.nextUrl.searchParams.get("statementDate");
  const bills = overview.view.bills; // newest first
  const i = wanted ? bills.findIndex(b => b.statementDate.toISOString().slice(0, 10) === wanted) : 0;
  const line = bills[i];
  if (!line) return NextResponse.json({ error: "No bank bill for this card yet" }, { status: 404 });
  const prev = bills[i + 1] ?? null;

  const end = line.statementDate.getTime();
  const start = prev ? prev.statementDate.getTime() : end - 31 * 86_400_000;
  const cycle = overview.entries
    .filter(e => e.date.getTime() > start && e.date.getTime() <= end)
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const rejected = card.last4
    ? await db.parsedTransaction.findMany({
        where: { userId: me.id, status: "REJECTED", last4: card.last4, paymentMethod: "CREDIT_CARD", date: { gt: new Date(start), lte: new Date(end) } },
        select: { id: true, date: true, merchant: true, bank: true, amount: true },
        orderBy: { date: "asc" },
      })
    : [];
  return NextResponse.json({
    statementDate: line.statementDate.toISOString().slice(0, 10),
    cycleStart: new Date(start).toISOString().slice(0, 10),
    previousBill: prev ? prev.totalDue : null,
    bank: line.totalDue,
    logged: line.appTotal,
    delta: line.difference,
    entries: cycle.map(e => ({ id: e.id, date: e.date, name: e.name, amount: e.amount, kind: e.kind })),
    rejected: rejected.map(r => ({ id: r.id, date: r.date, name: r.merchant ?? r.bank, amount: r.amount })),
  });
}

const ActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), itemId: z.string(), toCardId: z.string() }),
  z.object({ action: z.literal("remove"), itemId: z.string() }),
  z.object({ action: z.literal("restore"), parsedId: z.string() }),
  // "Bank is right": one entry that closes the gap (fees/GST/interest when
  // the bank billed more, a credit adjustment when it billed less).
  z.object({ action: z.literal("acceptBank"), delta: z.number().finite().refine(n => n !== 0), statementDate: z.string() }),
]);

export async function POST(req: NextRequest, { params }: Ctx) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  const { cardId } = await params;
  const card = await loadCard(me.id, cardId);
  if (!card) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = validate(ActionSchema, await req.json());
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (body.action === "move" || body.action === "remove") {
    // This card's entries, or a linked card's that count toward this bill.
    const linked = await db.creditCard.findMany({ where: { billedWithCardId: card.id, userId: me.id }, select: { templateId: true } });
    const item = await db.adHocItem.findFirst({
      where: { id: body.itemId, ccTemplateId: { in: [card.templateId, ...linked.map(l => l.templateId)] }, month: { userId: me.id } },
      select: { id: true },
    });
    if (!item) return NextResponse.json({ error: "Charge not found" }, { status: 404 });
    if (body.action === "remove") {
      await db.adHocItem.delete({ where: { id: item.id } });
    } else {
      const to = await db.creditCard.findFirst({ where: { id: body.toCardId, userId: me.id }, select: { templateId: true } });
      if (!to) return NextResponse.json({ error: "Card not found" }, { status: 404 });
      await db.adHocItem.update({ where: { id: item.id }, data: { ccTemplateId: to.templateId } });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "restore") {
    const p = await db.parsedTransaction.findFirst({ where: { id: body.parsedId, userId: me.id, status: "REJECTED" } });
    if (!p) return NextResponse.json({ error: "Not found" }, { status: 404 });
    await db.parsedTransaction.update({ where: { id: p.id }, data: { status: "PENDING" } });
    const r = await reviewParsedTransaction(me.id, p.id, { action: "approve", ccTemplateId: card.templateId });
    if (r.status !== 200) {
      await db.parsedTransaction.update({ where: { id: p.id }, data: { status: "REJECTED" } });
      return NextResponse.json(r.json, { status: r.status });
    }
    return NextResponse.json({ ok: true });
  }

  // acceptBank: dated on the bill date, so it lands inside that bill.
  const day = new Date(`${body.statementDate}T00:00:00Z`);
  const { month, year } = monthYearOf(day);
  const monthRow = await db.month.findFirst({ where: { userId: me.id, month, year }, select: { id: true } });
  if (!monthRow) return NextResponse.json({ error: `Open ${month}/${year} in the app first` }, { status: 400 });
  const more = body.delta > 0;
  await db.adHocItem.create({
    data: {
      monthId: monthRow.id,
      name: more ? "Bank charges (fees, GST, interest)" : "Bank bill adjustment",
      amount: Math.round(Math.abs(body.delta) * 100) / 100, type: "EXPENSE",
      category: "MISCELLANEOUS", subCategory: more ? "Bank Charges" : null,
      ccTemplateId: card.templateId, isCredit: !more, cardEntryKind: more ? "fee" : "adjustment", date: day,
      notes: "Added to match the bank bill",
    },
  });
  return NextResponse.json({ ok: true });
}
