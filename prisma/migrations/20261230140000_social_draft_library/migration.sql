-- NEW-03 (issue #209, children #228-#230): social draft library.
-- Additive table only. DRAFT-ONLY BY DESIGN: no publishing code path
-- exists (LinkedIn/Instagram platform API access is not authorized);
-- drafts support revision history, human approval and manual handoff.
-- Rollback: DROP TABLE.

CREATE TABLE "SocialDraft" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "leadId" TEXT,
    "campaignId" TEXT,
    "platform" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "charCount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "revisionHistory" TEXT,
    "reviewedBy" TEXT,
    "reviewedAt" DATETIME,
    "reviewNote" TEXT,
    "handoffNote" TEXT,
    "handoffAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "SocialDraft_userId_idx" ON "SocialDraft"("userId");
CREATE INDEX "SocialDraft_userId_platform_status_idx" ON "SocialDraft"("userId", "platform", "status");
CREATE INDEX "SocialDraft_leadId_idx" ON "SocialDraft"("leadId");
CREATE INDEX "SocialDraft_status_idx" ON "SocialDraft"("status");
