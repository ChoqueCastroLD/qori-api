-- Overhaul (Dec 2026). Additive only: new nullable/defaulted columns, new tables
-- and indexes. The previous release keeps working against this schema, so a
-- rollback of the code never needs a rollback of the database.

-- AlterTable
ALTER TABLE "Raffle" ADD COLUMN     "changeLog" JSONB,
ADD COLUMN     "fairVersion" INTEGER,
ADD COLUMN     "frozenAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "TopUp" ADD COLUMN     "checkedAt" TIMESTAMP(3),
ADD COLUMN     "checks" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailAlerts" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "lastIp" TEXT,
ADD COLUMN     "lastSeenAt" TIMESTAMP(3),
ADD COLUMN     "signupIp" TEXT;

-- CreateTable
CREATE TABLE "PushSubscription" (
    "id" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userId" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastOkAt" TIMESTAMP(3),

    CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Setting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Setting_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "AdminLog" (
    "id" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint");

-- CreateIndex
CREATE INDEX "PushSubscription_userId_idx" ON "PushSubscription"("userId");

-- CreateIndex
CREATE INDEX "AdminLog_createdAt_idx" ON "AdminLog"("createdAt");

-- CreateIndex
CREATE INDEX "BingoCard_orderId_idx" ON "BingoCard"("orderId");

-- CreateIndex
CREATE INDEX "LedgerEntry_refType_refId_idx" ON "LedgerEntry"("refType", "refId");

-- CreateIndex
CREATE INDEX "Order_raffleId_status_idx" ON "Order"("raffleId", "status");

-- CreateIndex
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

-- CreateIndex
CREATE INDEX "Ticket_raffleId_ownerId_idx" ON "Ticket"("raffleId", "ownerId");

-- CreateIndex
CREATE INDEX "Ticket_orderId_idx" ON "Ticket"("orderId");

-- CreateIndex
CREATE INDEX "User_signupIp_idx" ON "User"("signupIp");

-- CreateIndex
CREATE INDEX "User_lastIp_idx" ON "User"("lastIp");

-- CreateIndex
CREATE INDEX "Winner_userId_idx" ON "Winner"("userId");

-- AddForeignKey
ALTER TABLE "PushSubscription" ADD CONSTRAINT "PushSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Money can only be credited once, enforced by the database itself. These are
-- partial unique indexes, which the Prisma schema language can't express.
CREATE UNIQUE INDEX "ledger_topup_once" ON "LedgerEntry"("refId") WHERE "type" = 'TOPUP' AND "refType" = 'topup';
CREATE UNIQUE INDEX "ledger_refund_once" ON "LedgerEntry"("refId") WHERE "type" = 'REFUND' AND "refType" = 'order';

-- Results emails were skipped for every bingo and for any raffle past the 20th
-- drawn one. Everything already drawn is old news: mark it as handled so the
-- fixed notifier starts clean instead of writing to people about past raffles.
INSERT INTO "NotificationLog" ("id", "raffleId", "kind", "createdAt")
SELECT 'mig_' || md5("id" || ':results'), "id", 'results', CURRENT_TIMESTAMP FROM "Raffle" WHERE "status" = 'DRAWN'
ON CONFLICT ("raffleId", "kind") DO NOTHING;

-- Raffles still to be drawn will use the first drand round after their list is
-- sealed. Say so on their page from now on (the draw itself already does it).
UPDATE "Raffle" SET "fairVersion" = 2, "entropySource" = 'drand: la primera ronda publicada después de cerrar la lista de participantes'
WHERE "status" IN ('DRAFT', 'OPEN') AND NOT "legacy";

-- "Order" goes last on purpose: it waits for whoever is buying at that moment,
-- and by now nothing they could be waiting for in turn is left to do.
ALTER TABLE "Order" ADD COLUMN     "requestId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Order_userId_requestId_key" ON "Order"("userId", "requestId");

-- DropIndex
DROP INDEX "Order_raffleId_idx";
