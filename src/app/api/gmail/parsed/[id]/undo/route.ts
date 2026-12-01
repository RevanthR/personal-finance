import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireApiUser } from "@/lib/api-auth";

// POST /api/gmail/parsed/[id]/undo: take back an auto-added import. Deletes
// the entry it created and puts the import back in the review queue.
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  const { id } = await params;
  const p = await db.parsedTransaction.findFirst({ where: { id, userId: me.id, autoAddedAt: { not: null } } });
  if (!p) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await db.$transaction(async tx => {
    if (p.adHocItemId) await tx.adHocItem.deleteMany({ where: { id: p.adHocItemId, month: { userId: me.id } } });
    await tx.parsedTransaction.update({ where: { id }, data: { status: "PENDING", autoAddedAt: null, adHocItemId: null } });
  });
  return NextResponse.json({ ok: true });
}
