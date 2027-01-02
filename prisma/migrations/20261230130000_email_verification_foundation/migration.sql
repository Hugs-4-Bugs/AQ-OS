-- NEW-02 (issue #208, children #223-#227): email verification and
-- suppression foundation. Additive tables only — no existing column
-- changes, no data migration required. Rollback: DROP TABLE both.

CREATE TABLE "EmailVerification" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "confidence" REAL,
    "detail" TEXT,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME
);
CREATE UNIQUE INDEX "EmailVerification_email_key" ON "EmailVerification"("email");
CREATE INDEX "EmailVerification_status_idx" ON "EmailVerification"("status");
CREATE INDEX "EmailVerification_checkedAt_idx" ON "EmailVerification"("checkedAt");

CREATE TABLE "EmailSuppression" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "email" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "reason" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'system',
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "EmailSuppression_email_userId_orgId_key" ON "EmailSuppression"("email", "userId", "orgId");
-- SQLite treats NULLs as distinct in the composite unique index above, so
-- rows scoped WITHOUT a workspace would bypass DB-level duplicate
-- protection. Partial unique indexes close both cases explicitly.
CREATE UNIQUE INDEX "EmailSuppression_personal_key" ON "EmailSuppression"("email", "userId") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "EmailSuppression_workspace_key" ON "EmailSuppression"("email", "userId", "orgId") WHERE "orgId" IS NOT NULL;
CREATE INDEX "EmailSuppression_email_idx" ON "EmailSuppression"("email");
CREATE INDEX "EmailSuppression_userId_idx" ON "EmailSuppression"("userId");
CREATE INDEX "EmailSuppression_orgId_idx" ON "EmailSuppression"("orgId");
