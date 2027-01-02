-- ═══════════════════════════════════════════════════════════════════
-- Migration: global_discovery_email_verification (20261231, appended)
-- Purpose : Additive schema for #190/#191/#223/#224/#262 —
--           1. Lead.providerRecordId  : provider-stable record id
--              (Apollo organization id, GLEIF LEI, Companies House
--              number, OSM element id, …) for field-level provenance.
--              Nullable, additive; legacy rows read as null.
--           2. ProviderUsageEvent      : one row per billable external
--              provider operation (Apollo search page, MillionVerifier
--              credit, Hunter search). UNIQUE(requestId) is the
--              idempotency backstop so retried runs never double-count.
--           3. EmailVerificationBulkJob: MillionVerifier bulk
--              verification pipeline state (upload → poll → download →
--              reconcile). UNIQUE(provider, fileProviderId) makes a
--              provider job reconcilable at most once. Verification
--              verdicts themselves are upserted into the existing
--              EmailVerification table (idempotent on email).
--           4. Casing completion: migration 20261229100000 created
--              table "AIUsageEvent" while schema.prisma declares
--              model AiUsageEvent (no @@map). SQLite itself is
--              case-insensitive for table names so runtime worked,
--              but `prisma migrate diff` (fresh deploy vs schema)
--              reported the pair as drift. Rename to the canonical
--              schema name so fresh deploys match schema.prisma
--              EXACTLY. Data-preserving RENAME (rows are untouched).
-- Safety  : 100% ADDITIVE (one nullable column + two new tables + one
--           data-preserving RENAME of an existing table to its
--           canonical schema name). No data is altered or removed.
-- ═══════════════════════════════════════════════════════════════════

-- 0. Canonical casing for AiUsageEvent (data-preserving rename).
--    SQLite refuses a direct case-only RENAME ("there is already another
--    table or index with this name"), so hop through a temporary name.
ALTER TABLE "AIUsageEvent" RENAME TO "AIUsageEvent_case_fix_tmp";
ALTER TABLE "AIUsageEvent_case_fix_tmp" RENAME TO "AiUsageEvent";

-- 1. Lead.providerRecordId (nullable provenance column)
ALTER TABLE "Lead" ADD COLUMN "providerRecordId" TEXT;

-- 2. ProviderUsageEvent
CREATE TABLE "ProviderUsageEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "requestId" TEXT NOT NULL,
    "userId" TEXT,
    "orgId" TEXT,
    "provider" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "units" INTEGER NOT NULL DEFAULT 1,
    "creditCost" INTEGER NOT NULL DEFAULT 0,
    "success" BOOLEAN NOT NULL DEFAULT true,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ProviderUsageEvent_requestId_key" ON "ProviderUsageEvent"("requestId");
CREATE INDEX "ProviderUsageEvent_userId_createdAt_idx" ON "ProviderUsageEvent"("userId", "createdAt");
CREATE INDEX "ProviderUsageEvent_orgId_createdAt_idx" ON "ProviderUsageEvent"("orgId", "createdAt");
CREATE INDEX "ProviderUsageEvent_provider_operation_idx" ON "ProviderUsageEvent"("provider", "operation");
CREATE INDEX "ProviderUsageEvent_createdAt_idx" ON "ProviderUsageEvent"("createdAt");

-- 3. EmailVerificationBulkJob
CREATE TABLE "EmailVerificationBulkJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'millionverifier',
    "fileProviderId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'uploaded',
    "totalEmails" INTEGER NOT NULL DEFAULT 0,
    "processedCount" INTEGER NOT NULL DEFAULT 0,
    "resultCountsJson" TEXT,
    "failedRowsJson" TEXT,
    "error" TEXT,
    "creditsUsed" INTEGER,
    "uploadedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME
);
CREATE UNIQUE INDEX "EmailVerificationBulkJob_provider_fileProviderId_key" ON "EmailVerificationBulkJob"("provider", "fileProviderId");
CREATE INDEX "EmailVerificationBulkJob_userId_status_idx" ON "EmailVerificationBulkJob"("userId", "status");
CREATE INDEX "EmailVerificationBulkJob_orgId_status_idx" ON "EmailVerificationBulkJob"("orgId", "status");
CREATE INDEX "EmailVerificationBulkJob_uploadedAt_idx" ON "EmailVerificationBulkJob"("uploadedAt");
