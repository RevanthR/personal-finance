import { requireApiUser } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validate, zName, zDay, zMoney } from "@/lib/validation";
import { revalidatePath } from "next/cache";

const CardPatchSchema = z.object({
  name:         zName.optional(),
  bank:         z.string().trim().max(100).nullable().optional(),
  network:      z.enum(["Visa", "Mastercard", "Rupay", "Amex"]).nullable().optional(),
  last4:        z.string().trim().regex(/^\d{4}$/).nullable().optional(),
  statementDay: zDay.nullable().optional(),
  dueDateDay:   zDay.nullable().optional(),
  creditLimit:  zMoney.nullable().optional(),
  isActive:     z.boolean().optional(),
  // Billed together with another card (one statement); null to unlink.
  billedWithCardId: z.string().nullable().optional(),
  // What was owed when tracking began (used until the first bank bill).
  openingBalance:   z.number().finite().min(-10_000_000).max(10_000_000).nullable().optional(),
});

// PATCH — update card metadata
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ cardId: string }> }
) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;

  const { cardId } = await params;

  const card = await db.creditCard.findFirst({
    where: { id: cardId, userId: me.id },
    include: { template: true },
  });
  if (!card) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const parsed = validate(CardPatchSchema, await req.json());
  if (!parsed.ok) return parsed.response;
  const { name, bank, network, last4, statementDay, dueDateDay, creditLimit, isActive, billedWithCardId, openingBalance } = parsed.data;
  if (billedWithCardId) {
    if (billedWithCardId === cardId) return NextResponse.json({ error: "A card can't be billed with itself" }, { status: 400 });
    const parent = await db.creditCard.findFirst({ where: { id: billedWithCardId, userId: me.id, billedWithCardId: null }, select: { id: true } });
    if (!parent) return NextResponse.json({ error: "Card not found" }, { status: 400 });
  }

  // Update template fields (name, statementDay, dueDateDay, creditLimit, isActive)
  if (name !== undefined || statementDay !== undefined || dueDateDay !== undefined || creditLimit !== undefined || isActive !== undefined) {
    await db.lineItemTemplate.update({
      where: { id: card.templateId },
      data: {
        ...(name         !== undefined && { name }),
        ...(statementDay !== undefined && { statementDay }),
        ...(dueDateDay   !== undefined && { dueDateDay }),
        ...(creditLimit  !== undefined && { creditLimit }),
        ...(isActive     !== undefined && { isActive }),
      },
    });
  }

  const updated = await db.creditCard.update({
    where: { id: cardId },
    data: {
      ...(bank    !== undefined && { bank:    bank    ?? null }),
      ...(network !== undefined && { network: network ?? null }),
      ...(last4   !== undefined && { last4:   last4   ?? null }),
      ...(billedWithCardId !== undefined && { billedWithCardId: billedWithCardId ?? null }),
      ...(openingBalance   !== undefined && { openingBalance: openingBalance ?? null, openingDate: openingBalance == null ? null : new Date() }),
    },
    include: {
      template: {
        select: { id: true, name: true, isActive: true, statementDay: true, dueDateDay: true, creditLimit: true },
      },
    },
  });

  revalidatePath("/cards");
  revalidatePath("/dashboard");
  return NextResponse.json(updated);
}

// DELETE — deactivate (soft-delete) a CC card
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ cardId: string }> }
) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;

  const { cardId } = await params;

  const card = await db.creditCard.findFirst({
    where: { id: cardId, userId: me.id },
  });
  if (!card) return NextResponse.json({ error: "Not found" }, { status: 404 });

  await db.lineItemTemplate.update({
    where: { id: card.templateId },
    data: { isActive: false },
  });

  revalidatePath("/cards");
  revalidatePath("/dashboard");
  return NextResponse.json({ ok: true });
}
