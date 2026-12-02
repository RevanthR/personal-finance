-- Card passbook rework (src/lib/card-ledger.ts)
ALTER TABLE "AdHocItem" ADD COLUMN "cardEntryKind" TEXT;
ALTER TABLE "CreditCard" ADD COLUMN "billedWithCardId" TEXT,
ADD COLUMN "openingBalance" DOUBLE PRECISION,
ADD COLUMN "openingDate" TIMESTAMP(3);
ALTER TABLE "CardStatement" ADD COLUMN "minimumDue" DOUBLE PRECISION;
