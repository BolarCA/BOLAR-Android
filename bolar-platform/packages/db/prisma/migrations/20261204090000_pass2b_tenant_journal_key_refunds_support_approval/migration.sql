-- Review pass 2B.
-- B-4: journal idempotency keys are unique per tenant, not globally (a client-chosen key in org A must never block org B).
DROP INDEX IF EXISTS "JournalEntry_idempotencyKey_key";
CREATE UNIQUE INDEX "JournalEntry_tenantOrgId_idempotencyKey_key" ON "JournalEntry"("tenantOrgId", "idempotencyKey");
-- B-14: cumulative refunded amount per payment (partial refunds keep the payment collectable).
ALTER TABLE "Payment" ADD COLUMN "refundedCents" INTEGER NOT NULL DEFAULT 0;
UPDATE "Payment" SET "refundedCents" = "amountCents" WHERE status = 'refunded';
-- B-11: support sessions carry an explicit approval timestamp; agent-started sessions wait for a platform admin.
ALTER TABLE "SupportSession" ADD COLUMN "approvedAt" TIMESTAMP(3);
UPDATE "SupportSession" SET "approvedAt" = "startedAt" WHERE "approvedBy" IS NOT NULL;
