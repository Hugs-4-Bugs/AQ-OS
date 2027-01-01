-- W3-B: credits ledger idempotency key (additive; legacy rows keep NULL)
ALTER TABLE "CreditsLedger" ADD COLUMN "idempotencyKey" TEXT;
CREATE UNIQUE INDEX "CreditsLedger_userId_idempotencyKey_key" ON "CreditsLedger"("userId", "idempotencyKey");
