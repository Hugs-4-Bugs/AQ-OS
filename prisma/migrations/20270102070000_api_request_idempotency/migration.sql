-- W4-D: durable Idempotency-Key replay store for POST /api/v1 (NEW-07 / §18).
-- Additive only — no existing table is touched.
CREATE TABLE "ApiRequestIdempotency" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "apiKeyId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT,
    "endpoint" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "responseBody" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One replayable response per (API key, Idempotency-Key). Concurrent
-- duplicate inserts lose with P2002 and re-read the winner's row.
CREATE UNIQUE INDEX "ApiRequestIdempotency_apiKeyId_idempotencyKey_key" ON "ApiRequestIdempotency"("apiKeyId", "idempotencyKey");

-- Opportunistic TTL purge (24h) support.
CREATE INDEX "ApiRequestIdempotency_createdAt_idx" ON "ApiRequestIdempotency"("createdAt");
