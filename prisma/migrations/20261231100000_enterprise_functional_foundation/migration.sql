-- NEW-11 functional foundation (#254–#256): custom-object relationships,
-- workflow rules, segments, campaigns + marketing-automation data model,
-- business units + reporting. NEW-02 (#226) warmup provider lifecycle.
-- NEW-03 (#230) social account connections + governed external actions.
-- NEW-05 (#236) queryable lead stage history.
--
-- Additive tables only. No FK constraints (house convention — tenant
-- isolation is enforced in the service layer). Tenancy follows the F1
-- pattern: userId = scope owner (org.ownerId for workspace scope, the
-- user for personal scope), orgId NULL for personal scope.
--
-- Partial unique indexes repeat the parent-column unique indexes for the
-- NULL-orgId case because SQLite treats NULLs as distinct in composite
-- unique indexes (same convention as 20261230200000).
--
-- Rollback (all additive — drops only these tables, in dependency-safe order):
--   DROP TABLE IF EXISTS "LeadStageHistory";
--   DROP TABLE IF EXISTS "SocialExternalAction";
--   DROP TABLE IF EXISTS "SocialAccountConnection";
--   DROP TABLE IF EXISTS "WarmupProviderConfig";
--   DROP TABLE IF EXISTS "WarmupMailbox";
--   DROP TABLE IF EXISTS "CustomObjectReport";
--   DROP TABLE IF EXISTS "BusinessUnitMember";
--   DROP TABLE IF EXISTS "BusinessUnit";
--   DROP TABLE IF EXISTS "SuppressionEntry";
--   DROP TABLE IF EXISTS "CampaignMembership";
--   DROP TABLE IF EXISTS "CampaignStep";
--   DROP TABLE IF EXISTS "Campaign";
--   DROP TABLE IF EXISTS "CustomObjectSegment";
--   DROP TABLE IF EXISTS "CustomObjectWorkflowRun";
--   DROP TABLE IF EXISTS "CustomObjectWorkflowRule";
--   DROP TABLE IF EXISTS "CustomObjectLinkValue";
--   DROP TABLE IF EXISTS "CustomObjectLink";
-- The 141 baseline tables (and every other pre-existing table) are untouched.

-- ── S1: custom object relationships ──────────────────────────────────────────
CREATE TABLE "CustomObjectLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "objectId" TEXT NOT NULL,
    "relatedObjectType" TEXT NOT NULL DEFAULT 'custom_object',
    "relatedObjectId" TEXT NOT NULL,
    "apiName" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "cardinality" TEXT NOT NULL,
    "onDeletePolicy" TEXT NOT NULL DEFAULT 'detach',
    "description" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomObjectLink_objectId_apiName_key" ON "CustomObjectLink"("objectId", "apiName");
CREATE INDEX "CustomObjectLink_relatedObjectId_idx" ON "CustomObjectLink"("relatedObjectId");

CREATE TABLE "CustomObjectLinkValue" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "linkId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "relatedRecordId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CustomObjectLinkValue_linkId_recordId_relatedRecordId_key" ON "CustomObjectLinkValue"("linkId", "recordId", "relatedRecordId");
CREATE INDEX "CustomObjectLinkValue_linkId_recordId_idx" ON "CustomObjectLinkValue"("linkId", "recordId");
CREATE INDEX "CustomObjectLinkValue_recordId_idx" ON "CustomObjectLinkValue"("recordId");
CREATE INDEX "CustomObjectLinkValue_userId_orgId_idx" ON "CustomObjectLinkValue"("userId", "orgId");

-- ── S2: custom-object workflow rules + runs ─────────────────────────────────
CREATE TABLE "CustomObjectWorkflowRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "objectId" TEXT NOT NULL,
    "apiName" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "triggerType" TEXT NOT NULL,
    "triggerConfig" TEXT NOT NULL DEFAULT '{}',
    "conditionFilters" TEXT NOT NULL DEFAULT '[]',
    "actions" TEXT NOT NULL DEFAULT '[]',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "maxRunsPerDay" INTEGER NOT NULL DEFAULT 100,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomObjectWorkflowRule_objectId_apiName_key" ON "CustomObjectWorkflowRule"("objectId", "apiName");
CREATE INDEX "CustomObjectWorkflowRule_objectId_isActive_idx" ON "CustomObjectWorkflowRule"("objectId", "isActive");

CREATE TABLE "CustomObjectWorkflowRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ruleId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "output" TEXT,
    "error" TEXT,
    "triggeredByRunId" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME
);
CREATE INDEX "CustomObjectWorkflowRun_ruleId_recordId_idx" ON "CustomObjectWorkflowRun"("ruleId", "recordId");
CREATE INDEX "CustomObjectWorkflowRun_recordId_idx" ON "CustomObjectWorkflowRun"("recordId");

-- ── S3: segments over custom objects ────────────────────────────────────────
CREATE TABLE "CustomObjectSegment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "objectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "filters" TEXT NOT NULL DEFAULT '[]',
    "isShared" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomObjectSegment_objectId_createdBy_name_key" ON "CustomObjectSegment"("objectId", "createdBy", "name");
CREATE INDEX "CustomObjectSegment_objectId_isShared_idx" ON "CustomObjectSegment"("objectId", "isShared");

-- ── S4: campaigns, steps, memberships, suppression ───────────────────────────
CREATE TABLE "Campaign" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "entrySegmentId" TEXT,
    "description" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "Campaign_userId_orgId_name_key" ON "Campaign"("userId", "orgId", "name");
CREATE UNIQUE INDEX "Campaign_personal_key" ON "Campaign"("userId", "orgId", "name") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "Campaign_workspace_key" ON "Campaign"("userId", "orgId", "name") WHERE "orgId" IS NOT NULL;
CREATE INDEX "Campaign_userId_orgId_status_idx" ON "Campaign"("userId", "orgId", "status");
CREATE INDEX "Campaign_entrySegmentId_idx" ON "Campaign"("entrySegmentId");

CREATE TABLE "CampaignStep" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "campaignId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "stepType" TEXT NOT NULL,
    "config" TEXT NOT NULL DEFAULT '{}',
    "suppressionEnforced" BOOLEAN NOT NULL DEFAULT true,
    "frequencyCapKey" TEXT
);
CREATE UNIQUE INDEX "CampaignStep_campaignId_position_key" ON "CampaignStep"("campaignId", "position");

CREATE TABLE "CampaignMembership" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "campaignId" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "contactRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "currentStepPosition" INTEGER NOT NULL DEFAULT 0,
    "stepEnteredAt" DATETIME,
    "enteredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "exitedAt" DATETIME,
    "exitReason" TEXT
);
CREATE UNIQUE INDEX "CampaignMembership_campaignId_recordId_key" ON "CampaignMembership"("campaignId", "recordId");
CREATE INDEX "CampaignMembership_campaignId_status_idx" ON "CampaignMembership"("campaignId", "status");
CREATE INDEX "CampaignMembership_contactRef_idx" ON "CampaignMembership"("contactRef");

CREATE TABLE "SuppressionEntry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "contactRef" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "SuppressionEntry_userId_orgId_contactRef_key" ON "SuppressionEntry"("userId", "orgId", "contactRef");
CREATE UNIQUE INDEX "SuppressionEntry_personal_key" ON "SuppressionEntry"("userId", "orgId", "contactRef") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "SuppressionEntry_workspace_key" ON "SuppressionEntry"("userId", "orgId", "contactRef") WHERE "orgId" IS NOT NULL;
CREATE INDEX "SuppressionEntry_userId_orgId_idx" ON "SuppressionEntry"("userId", "orgId");

-- ── S5: business units, membership, saved reports ───────────────────────────
CREATE TABLE "BusinessUnit" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "BusinessUnit_orgId_name_key" ON "BusinessUnit"("orgId", "name");

CREATE TABLE "BusinessUnitMember" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "unitId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "BusinessUnitMember_unitId_userId_key" ON "BusinessUnitMember"("unitId", "userId");

CREATE TABLE "CustomObjectReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "unitId" TEXT,
    "objectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "definition" TEXT NOT NULL DEFAULT '{}',
    "isShared" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "CustomObjectReport_userId_orgId_idx" ON "CustomObjectReport"("userId", "orgId");
CREATE INDEX "CustomObjectReport_unitId_idx" ON "CustomObjectReport"("unitId");

-- ── NEW-02 (#226): warmup provider lifecycle (no provider authorized yet) ───
CREATE TABLE "WarmupMailbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "emailAddress" TEXT NOT NULL,
    "displayName" TEXT,
    "providerKey" TEXT,
    "status" TEXT NOT NULL DEFAULT 'not_configured',
    "rampStage" INTEGER NOT NULL DEFAULT 0,
    "dailyVolumeCap" INTEGER NOT NULL DEFAULT 0,
    "sentToday" INTEGER NOT NULL DEFAULT 0,
    "lastActivityAt" DATETIME,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "pauseReason" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "WarmupMailbox_userId_orgId_emailAddress_key" ON "WarmupMailbox"("userId", "orgId", "emailAddress");
CREATE UNIQUE INDEX "WarmupMailbox_personal_key" ON "WarmupMailbox"("userId", "orgId", "emailAddress") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "WarmupMailbox_workspace_key" ON "WarmupMailbox"("userId", "orgId", "emailAddress") WHERE "orgId" IS NOT NULL;
CREATE INDEX "WarmupMailbox_userId_orgId_status_idx" ON "WarmupMailbox"("userId", "orgId", "status");

CREATE TABLE "WarmupProviderConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "providerKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'not_authorized',
    "evaluationNotes" TEXT,
    "config" TEXT NOT NULL DEFAULT '{}',
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "WarmupProviderConfig_userId_orgId_providerKey_key" ON "WarmupProviderConfig"("userId", "orgId", "providerKey");
CREATE UNIQUE INDEX "WarmupProviderConfig_personal_key" ON "WarmupProviderConfig"("userId", "orgId", "providerKey") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "WarmupProviderConfig_workspace_key" ON "WarmupProviderConfig"("userId", "orgId", "providerKey") WHERE "orgId" IS NOT NULL;

-- ── NEW-03 (#230): social connections + governed external actions ───────────
CREATE TABLE "SocialAccountConnection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "platform" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_authorization',
    "accountHandle" TEXT,
    "grantedScopes" TEXT NOT NULL DEFAULT '[]',
    "consentAt" DATETIME,
    "authorizedAt" DATETIME,
    "revokedAt" DATETIME,
    "revocationReason" TEXT,
    "lastCheckedAt" DATETIME,
    "rateLimitState" TEXT NOT NULL DEFAULT '{}',
    "createdBy" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "SocialAccountConnection_userId_orgId_platform_key" ON "SocialAccountConnection"("userId", "orgId", "platform");
CREATE UNIQUE INDEX "SocialAccountConnection_personal_key" ON "SocialAccountConnection"("userId", "orgId", "platform") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "SocialAccountConnection_workspace_key" ON "SocialAccountConnection"("userId", "orgId", "platform") WHERE "orgId" IS NOT NULL;
CREATE INDEX "SocialAccountConnection_userId_orgId_status_idx" ON "SocialAccountConnection"("userId", "orgId", "status");

CREATE TABLE "SocialExternalAction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "connectionId" TEXT,
    "draftId" TEXT,
    "actionType" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_approval',
    "requestedBy" TEXT NOT NULL,
    "approvedBy" TEXT,
    "approvedAt" DATETIME,
    "executedAt" DATETIME,
    "refusalReason" TEXT,
    "outcome" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SocialExternalAction_userId_orgId_status_idx" ON "SocialExternalAction"("userId", "orgId", "status");
CREATE INDEX "SocialExternalAction_draftId_idx" ON "SocialExternalAction"("draftId");

-- ── NEW-05 (#236): queryable lead stage history ─────────────────────────────
CREATE TABLE "LeadStageHistory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "orgId" TEXT,
    "fromStage" TEXT,
    "toStage" TEXT NOT NULL,
    "changedBy" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "changedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "LeadStageHistory_leadId_changedAt_idx" ON "LeadStageHistory"("leadId", "changedAt");
CREATE INDEX "LeadStageHistory_orgId_changedAt_idx" ON "LeadStageHistory"("orgId", "changedAt");
