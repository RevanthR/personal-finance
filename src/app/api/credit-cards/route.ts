import { requireApiUser } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validate, zName, zDay, zMoney } from "@/lib/validation";
import { revalidatePath } from "next/cache";

const CardPostSchema = z.object({
  name:         zName,
  bank:         z.string().trim().max(100).optional(),
  network:      z.enum(["Visa", "Mastercard", "Rupay", "Amex"]).optional(),
  last4:        z.string().trim().regex(/^\d{4}$/).optional(),
  statementDay: zDay.optional(),
  dueDateDay:   zDay.optional(),
  creditLimit:  zMoney.optional(),
});

// GET — list all CC cards for the user (with current month's entry if it exists)
export async function GET() {
  const me = await requireApiUser();
  if (!me.ok) return me.response;

  const cards = await db.creditCard.findMany({
    where: { userId: me.id },
    include: {
      template: {
        select: {
          id: true, name: true, isActive: true,
          statementDay: true, dueDateDay: true, creditLimit: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  return NextResponse.json(cards);
}

// POST — create a new CC card
export async function POST(req: NextRequest) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;

  const parsed = validate(CardPostSchema, await req.json());
  if (!parsed.ok) return parsed.response;
  const { name, bank, network, last4, statementDay, dueDateDay, creditLimit } = parsed.data;

  const template = await db.lineItemTemplate.create({
    data: {
      userId:       me.id,
      name,
      category:     "CREDIT_CARD",
      amount:       0,
      isFixed:      false,
      statementDay: statementDay ?? null,
      dueDateDay:   dueDateDay   ?? null,
      creditLimit:  creditLimit  ?? null,
    },
  });

  const card = await db.creditCard.create({
    data: {
      templateId: template.id,
      userId:     me.id,
      bank:       bank    ?? null,
      network:    network ?? null,
      last4:      last4   ?? null,
    },
    include: {
      template: {
        select: { id: true, name: true, isActive: true, statementDay: true, dueDateDay: true, creditLimit: true },
      },
    },
  });

  // Pending Gmail imports from this card (the "new card detected" flow on
  // /imports) now point at it.
  if (last4) {
    await db.parsedTransaction.updateMany({
      where: { userId: me.id, status: "PENDING", last4 },
      data: { suggestedCcTemplateId: template.id },
    });
    revalidatePath("/imports");
  }

  revalidatePath("/receivables");
  revalidatePath("/dashboard");
  return NextResponse.json(card, { status: 201 });
}
