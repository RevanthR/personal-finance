import { after, NextResponse } from "next/server";
import { requireApiUser } from "@/lib/api-auth";
import { db } from "@/lib/db";
import { syncGmailForUser } from "@/lib/gmail/sync";

export const maxDuration = 60;

// Opening the app counts as "check for new mail" if the last sync is this
// old. Push (Pub/Sub) normally keeps it fresh; this covers a dropped or
// broken push. An incremental check is one cheap Gmail call when nothing
// is new, so it can run often.
const STALE_MS = 2 * 60 * 1000;

// POST /api/gmail/refresh: called by the app shell on open and on return to
// the foreground. Returns at once and syncs in the background (after()),
// only when the last sync is stale, so repeated opens cost nothing.
export async function POST() {
  const me = await requireApiUser();
  if (!me.ok) return me.response;

  const conn = await db.gmailConnection.findUnique({
    where: { userId: me.id },
    select: { lastSyncAt: true, needsReauth: true, syncingUntil: true },
  });
  if (!conn || conn.needsReauth) return NextResponse.json({ started: false });
  const fresh = conn.lastSyncAt && Date.now() - conn.lastSyncAt.getTime() < STALE_MS;
  const running = conn.syncingUntil && conn.syncingUntil > new Date();
  if (fresh || running) return NextResponse.json({ started: false });

  after(async () => {
    try {
      await syncGmailForUser(me.id);
    } catch (err) {
      console.error(`[gmail-refresh] sync failed for user ${me.id}:`, err instanceof Error ? err.message : err);
    }
  });
  return NextResponse.json({ started: true });
}
