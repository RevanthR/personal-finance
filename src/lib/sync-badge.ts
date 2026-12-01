import { db } from "@/lib/db";

export type SyncBadge = { count: number; needsReauth: boolean };

// The Sync nav badge: every PENDING import (likely duplicates included,
// they still need a dismiss) and a reconnect flag when the Gmail token died.
export async function getSyncBadge(userId: string): Promise<SyncBadge> {
  const [count, conn] = await Promise.all([
    db.parsedTransaction.count({ where: { userId, status: "PENDING" } }),
    db.gmailConnection.findUnique({ where: { userId }, select: { needsReauth: true } }),
  ]);
  return { count, needsReauth: !!conn?.needsReauth };
}
