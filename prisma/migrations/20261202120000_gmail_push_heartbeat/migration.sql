-- AlterTable
ALTER TABLE "GmailConnection" ADD COLUMN "lastPushAt" TIMESTAMP(3),
ADD COLUMN "lastCronAt" TIMESTAMP(3);
