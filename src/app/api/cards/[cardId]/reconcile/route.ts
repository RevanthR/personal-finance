import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireApiUser } from "@/lib/api-auth";
import { validate } from "@/lib/validation";
import { monthYearOf } from "@/lib/utils";
import { prevStatementDate } from "@/lib/cards";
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

// GET ?statementDate=YYYY-MM-DD (defaults to the latest confirmed bill)
export async function GET(req: NextRequest, { params }: Ctx) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  const { cardId } = await params;
  const card = await loadCard(me.id, cardId);
  if (!card || card.template.statementDay == null) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const wanted = req.nextUrl.searchParams.get("statementDate");
  const stmt = await db.cardStatement.findFirst({
    where: { cardId, confirmedAt: { not: null }, ...(wanted ? { statementDate: new Date(`${wanted}T00:00:00Z`) } : {}) },
    orderBy: { statementDate: "desc" },
  });
  if (!stmt || stmt.statementBalance == null) return NextResponse.json({ error: "No bank bill for this card yet" }, { status: 404 });

  const end = stmt.statementDate;
  const start = prevStatementDate(card.template.statementDay, end);
  const [charges, rejected] = await Promise.all([
    db.adHocItem.findMany({
      where: { ccTemplateId: card.templateId, isCardRepayment: false, date: { gte: start, lt: end }, month: { userId: me.id } },
      select: { id: true, date: true, name: true, amount: true, isCredit: true },
      orderBy: { date: "asc" },
    }),
    card.last4
      ? db.parsedTransaction.findMany({
          where: { userId: me.id, status: "REJECTED", last4: card.last4, paymentMethod: "CREDIT_CARD", date: { gte: start, lt: end } },
          select: { id: true, date: true, merchant: true, bank: true, amount: true },
          orderBy: { date: "asc" },
        })
      : Promise.resolve([]),
  ]);
  const logged = Math.round(charges.reduce((s, c) => s + (c.isCredit ? -c.amount : c.amount), 0) * 100) / 100;
  // The bill also carries what was unpaid from before; the cycle's own
  // charges should equal the bill minus that carried amount. Statement
  // totals here are for cards paid in full each month, so compare directly.
  return NextResponse.json({
    statementDate: end.toISOString().slice(0, 10),
    cycleStart: start.toISOString().slice(0, 10),
    bank: stmt.statementBalance,
    logged,
    delta: Math.round((stmt.statementBalance - logged) * 100) / 100,
    charges,
    rejected: rejected.map(r => ({ id: r.id, date: r.date, name: r.merchant ?? r.bank, amount: r.amount })),
  });
}

const ActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), itemId: z.string(), toCardId: z.string() }),
  z.object({ action: z.literal("remove"), itemId: z.string() }),
  z.object({ action: z.literal("restore"), parsedId: z.string() }),
  z.object({ action: z.literal("addCharges"), amount: z.number().positive().max(1_000_000), statementDate: z.string() }),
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
    const item = await db.adHocItem.findFirst({ where: { id: body.itemId, ccTemplateId: card.templateId, month: { userId: me.id } }, select: { id: true } });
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

  // addCharges: the bank billed more than the app logged (fees, GST,
  // interest, an EMI instalment). Recorded as one charge on the day before
  // the statement, so it lands in that bill.
  const day = new Date(new Date(`${body.statementDate}T00:00:00Z`).getTime() - 86_400_000);
  const { month, year } = monthYearOf(day);
  const monthRow = await db.month.findFirst({ where: { userId: me.id, month, year }, select: { id: true } });
  if (!monthRow) return NextResponse.json({ error: `Open ${month}/${year} in the app first` }, { status: 400 });
  await db.adHocItem.create({
    data: {
      monthId: monthRow.id, name: "Bank charges (fees, GST, interest)", amount: body.amount, type: "EXPENSE",
      category: "MISCELLANEOUS", subCategory: "Bank Charges", ccTemplateId: card.templateId, date: day,
      notes: "Added to match the bank statement",
    },
  });
  return NextResponse.json({ ok: true });
}
