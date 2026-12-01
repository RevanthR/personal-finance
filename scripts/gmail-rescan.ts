// One-off catch-up: re-reads recent Gmail for every connected user after a
// sync bug dropped emails. Clears sender-block streaks, forgets "seen" marks
// for emails that never produced a transaction, then runs a full scan.
// New finds land in the review queue (PENDING), nothing is auto-approved.
//
//   npx tsx scripts/gmail-rescan.ts [days=21]
import { db } from "../src/lib/db";
import { syncGmailForUser } from "../src/lib/gmail/sync";

async function main() {
  const days = Number(process.argv[2] ?? 21);
  const since = new Date(Date.now() - days * 86_400_000);
  const conns = await db.gmailConnection.findMany({ select: { userId: true } });

  for (const { userId } of conns) {
    await db.gmailSenderReputation.updateMany({ where: { userId }, data: { notTxnStreak: 0 } });

    const parsedIds = new Set(
      (await db.parsedTransaction.findMany({ where: { userId }, select: { gmailMessageId: true } })).map(p => p.gmailMessageId),
    );
    const seen = await db.gmailSeenMessage.findMany({ where: { userId, createdAt: { gte: since } }, select: { id: true, gmailMessageId: true } });
    const forget = seen.filter(s => !parsedIds.has(s.gmailMessageId)).map(s => s.id);
    await db.gmailSeenMessage.deleteMany({ where: { id: { in: forget } } });

    const result = await syncGmailForUser(userId, undefined, {
      forceFullScan: true, bypassLock: true, suppressPush: true, lookbackDays: days, maxMessages: 400,
    });
    const conn = await db.gmailConnection.findUnique({ where: { userId }, select: { lastSyncStats: true } });
    console.log(userId, { forgotten: forget.length, ...result }, conn?.lastSyncStats);
  }
  await db.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
