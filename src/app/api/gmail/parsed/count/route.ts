import { requireApiUser } from "@/lib/api-auth";
import { NextResponse } from "next/server";
import { getSyncBadge } from "@/lib/sync-badge";

// GET /api/gmail/parsed/count: the nav badge poll target. Pending review
// count plus whether Gmail needs reconnecting (same as the layout's value).
export async function GET() {
  const me = await requireApiUser();
  if (!me.ok) return me.response;
  return NextResponse.json(await getSyncBadge(me.id));
}
