import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { requireApiUser } from "@/lib/api-auth";
import { validate, zMoney, zDateStr } from "@/lib/validation";
import { saveBill } from "@/lib/cards-db";

// POST /api/cards/[cardId]/bill: type in a bank bill, for a bank whose
// statement email has no amount (most bills arrive by email on their own).
const Schema = z.object({
  totalDue: zMoney,
  dueDate: zDateStr,
  statementDate: zDateStr.optional(),
  minimumDue: zMoney.optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ cardId: string }> }) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  const { cardId } = await params;
  const parsed = validate(Schema, await req.json());
  if (!parsed.ok) return parsed.response;
  const card = await db.creditCard.findFirst({
    where: { id: cardId, userId: me.id },
    select: { id: true, userId: true, templateId: true, template: { select: { statementDay: true } } },
  });
  if (!card) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const b = parsed.data;
  await saveBill(
    { id: card.id, userId: card.userId, templateId: card.templateId, statementDay: card.template.statementDay },
    { totalDue: b.totalDue, dueDate: b.dueDate.slice(0, 10), minimumDue: b.minimumDue ?? null, statementDate: b.statementDate?.slice(0, 10) ?? null },
    new Date(),
    "manual",
  );
  revalidatePath("/cards");
  revalidatePath("/dashboard");
  return NextResponse.json({ ok: true });
}
