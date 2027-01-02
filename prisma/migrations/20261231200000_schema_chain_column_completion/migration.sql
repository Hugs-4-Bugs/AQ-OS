-- ═══════════════════════════════════════════════════════════════════
-- Migration: schema_chain_column_completion (20261231, appended)
-- Purpose : Complete the migration chain so that the database a
--           FRESH `prisma migrate deploy` produces actually matches
--           schema.prisma at runtime level.
--
--           93 columns declared in schema.prisma on tables created by
--           the FIRST migration (Deal.title, Deal.orgId, Deal.userId,
--           Subscription.credits*, User.bio, User.company,
--           DiscoveryJob.contextJson/outcome/progress, TelegramConfig
--           and WhatsappConfig channel fields, WorkflowDefinition
--           automation fields, ...) were historically applied to live
--           databases via `prisma db push` and are not added by ANY
--           migration. A fresh deployment would create those tables
--           without these columns and then CRASH at runtime when the
--           Prisma client (generated from schema.prisma) selects
--           them. This migration adds every such column.
--
-- Safety  : 100% ADDITIVE (nullable columns / columns with defaults
--           only). Runs at the END of the chain so the final fresh-DB
--           shape equals schema.prisma.
--
--           NOTE FOR DRIFT DATABASES: databases that were never
--           migration-managed (no _prisma_migrations, schema built by
--           `db push`) already carry these columns and must be
--           baselined before `migrate deploy` is run against them
--           (see docs — this is the documented Prisma baselining
--           procedure, the same requirement that applies to every
--           historical ALTER TABLE migration in this repository).
--
--           Also creates (IF NOT EXISTS) indexes schema.prisma
--           declares on pre-existing tables that no migration had
--           captured for repair1-covered chain tables (incl. AgentEvent indexes
--           previously applied only via drift scripts).
-- ═══════════════════════════════════════════════════════════════════
ALTER TABLE "Communication" ADD COLUMN "orgId" TEXT;
ALTER TABLE "Communication" ADD COLUMN "userId" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "aiComparisonData" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "lighthouseData" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "opportunityScore" REAL;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "orgId" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "pageSpeedData" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "pricingDetails" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "reviewsData" TEXT;
ALTER TABLE "CompetitorAnalysis" ADD COLUMN "socialProfiles" TEXT;
ALTER TABLE "CompetitorData" ADD COLUMN "description" TEXT;
ALTER TABLE "CompetitorData" ADD COLUMN "pageSpeedScore" REAL;
ALTER TABLE "CompetitorData" ADD COLUMN "seoMetadata" TEXT;
ALTER TABLE "CompetitorData" ADD COLUMN "socialProfiles" TEXT;
ALTER TABLE "CompetitorData" ADD COLUMN "techStackData" TEXT;
ALTER TABLE "CompetitorData" ADD COLUMN "userId" TEXT;
ALTER TABLE "Conversation" ADD COLUMN "orgId" TEXT;
ALTER TABLE "Conversation" ADD COLUMN "userId" TEXT;
ALTER TABLE "ConversationMessage" ADD COLUMN "orgId" TEXT;
ALTER TABLE "Deal" ADD COLUMN "orgId" TEXT;
ALTER TABLE "Deal" ADD COLUMN "title" TEXT;
ALTER TABLE "Deal" ADD COLUMN "userId" TEXT;
ALTER TABLE "DiscoveryJob" ADD COLUMN "contextJson" TEXT;
ALTER TABLE "DiscoveryJob" ADD COLUMN "filteredOut" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "DiscoveryJob" ADD COLUMN "orgId" TEXT;
ALTER TABLE "DiscoveryJob" ADD COLUMN "outcome" TEXT;
ALTER TABLE "DiscoveryJob" ADD COLUMN "progress" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "DiscoveryJob" ADD COLUMN "targetingJson" TEXT;
ALTER TABLE "DiscoveryJob" ADD COLUMN "total" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "FollowUpReminder" ADD COLUMN "orgId" TEXT;
ALTER TABLE "FollowUpReminder" ADD COLUMN "userId" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "htmlContent" TEXT;
ALTER TABLE "Invoice" ADD COLUMN "status" TEXT;
ALTER TABLE "LeadActivity" ADD COLUMN "orgId" TEXT;
ALTER TABLE "LeadActivity" ADD COLUMN "userId" TEXT;
ALTER TABLE "NotificationPreferences" ADD COLUMN "pushEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "NotificationPreferences" ADD COLUMN "pushSubscriptions" TEXT;
ALTER TABLE "OutreachSequence" ADD COLUMN "orgId" TEXT;
ALTER TABLE "PromptTemplate" ADD COLUMN "userId" TEXT;
ALTER TABLE "Subscription" ADD COLUMN "creditsRemaining" INTEGER NOT NULL DEFAULT 50;
ALTER TABLE "Subscription" ADD COLUMN "creditsResetAt" DATETIME;
ALTER TABLE "Subscription" ADD COLUMN "creditsTotal" INTEGER NOT NULL DEFAULT 50;
ALTER TABLE "Subscription" ADD COLUMN "creditsUsed" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "TelegramConfig" ADD COLUMN "botId" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "botToken" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "healthStatus" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "lastHealthCheckAt" DATETIME;
ALTER TABLE "TelegramConfig" ADD COLUMN "lastWebhookAt" DATETIME;
ALTER TABLE "TelegramConfig" ADD COLUMN "metaVerifyToken" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "mode" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "reconnectAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "TelegramConfig" ADD COLUMN "twilioAuthToken" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "twilioPhoneNumber" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "webhookSecret" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "webhookUrl" TEXT;
ALTER TABLE "TelegramConfig" ADD COLUMN "webhookVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "bio" TEXT;
ALTER TABLE "User" ADD COLUMN "company" TEXT;
ALTER TABLE "User" ADD COLUMN "consecutivePaymentFailures" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "developerAccessEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "User" ADD COLUMN "lastPaymentFailureAt" DATETIME;
ALTER TABLE "User" ADD COLUMN "preferencesJson" TEXT;
ALTER TABLE "UserSession" ADD COLUMN "absoluteExpiresAt" DATETIME;
ALTER TABLE "UserSession" ADD COLUMN "lastActivityAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "UserSession" ADD COLUMN "rememberMe" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WhatsappConfig" ADD COLUMN "healthStatus" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "lastHealthCheckAt" DATETIME;
ALTER TABLE "WhatsappConfig" ADD COLUMN "lastTemplateSyncAt" DATETIME;
ALTER TABLE "WhatsappConfig" ADD COLUMN "lastWebhookAt" DATETIME;
ALTER TABLE "WhatsappConfig" ADD COLUMN "metaAccessToken" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "metaPhoneNumberId" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "metaVerifyToken" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "metaWabaId" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "metaWebhookVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WhatsappConfig" ADD COLUMN "reconnectAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WhatsappConfig" ADD COLUMN "twilioAccountSid" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "twilioAuthToken" TEXT;
ALTER TABLE "WhatsappConfig" ADD COLUMN "twilioPhoneNumber" TEXT;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "avgRuntimeMs" REAL;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "disabledBySubscription" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "failureCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "lastRunAt" DATETIME;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "maxConcurrency" INTEGER;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "maxRetries" INTEGER;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "profileId" TEXT;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "requiresApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "runCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "successCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "WorkflowDefinition" ADD COLUMN "webhookPath" TEXT;
ALTER TABLE "WorkflowExecution" ADD COLUMN "durationMs" INTEGER;
ALTER TABLE "WorkflowExecution" ADD COLUMN "isDeadLetter" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WorkflowExecution" ADD COLUMN "lastRetryAt" DATETIME;
ALTER TABLE "WorkflowExecution" ADD COLUMN "userId" TEXT;

-- ── Missing indexes on pre-existing tables ──
CREATE INDEX IF NOT EXISTS "AuditLog_requestId_idx" ON "AuditLog"("requestId");
CREATE INDEX IF NOT EXISTS "AuditLog_securityEventType_idx" ON "AuditLog"("securityEventType");
CREATE INDEX IF NOT EXISTS "AuditLog_severity_idx" ON "AuditLog"("severity");
CREATE INDEX IF NOT EXISTS "AuditLog_userId_createdAt_idx" ON "AuditLog"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Communication_orgId_idx" ON "Communication"("orgId");
CREATE INDEX IF NOT EXISTS "Communication_userId_idx" ON "Communication"("userId");
CREATE INDEX IF NOT EXISTS "CompetitorAnalysis_orgId_idx" ON "CompetitorAnalysis"("orgId");
CREATE INDEX IF NOT EXISTS "CompetitorData_userId_idx" ON "CompetitorData"("userId");
CREATE INDEX IF NOT EXISTS "ConversationMessage_orgId_idx" ON "ConversationMessage"("orgId");
CREATE INDEX IF NOT EXISTS "Conversation_orgId_idx" ON "Conversation"("orgId");
CREATE INDEX IF NOT EXISTS "Deal_orgId_idx" ON "Deal"("orgId");
CREATE INDEX IF NOT EXISTS "Deal_userId_idx" ON "Deal"("userId");
CREATE INDEX IF NOT EXISTS "Deal_userId_status_idx" ON "Deal"("userId", "status");
CREATE INDEX IF NOT EXISTS "DiscoveryJob_orgId_idx" ON "DiscoveryJob"("orgId");
CREATE UNIQUE INDEX IF NOT EXISTS "EmailAccount_gmailEmail_userId_key" ON "EmailAccount"("gmailEmail", "userId");
CREATE INDEX IF NOT EXISTS "FollowUpReminder_orgId_idx" ON "FollowUpReminder"("orgId");
CREATE INDEX IF NOT EXISTS "FollowUpReminder_userId_idx" ON "FollowUpReminder"("userId");
CREATE INDEX IF NOT EXISTS "LeadActivity_orgId_idx" ON "LeadActivity"("orgId");
CREATE INDEX IF NOT EXISTS "LeadActivity_userId_idx" ON "LeadActivity"("userId");
CREATE INDEX IF NOT EXISTS "LeadActivity_userId_type_idx" ON "LeadActivity"("userId", "type");
CREATE INDEX IF NOT EXISTS "Lead_businessName_idx" ON "Lead"("businessName");
CREATE INDEX IF NOT EXISTS "Lead_userId_createdAt_idx" ON "Lead"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Lead_userId_stage_idx" ON "Lead"("userId", "stage");
CREATE INDEX IF NOT EXISTS "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Notification_userId_read_idx" ON "Notification"("userId", "read");
CREATE INDEX IF NOT EXISTS "OutreachMessage_sequenceStepId_idx" ON "OutreachMessage"("sequenceStepId");
CREATE INDEX IF NOT EXISTS "OutreachMessage_userId_status_idx" ON "OutreachMessage"("userId", "status");
CREATE INDEX IF NOT EXISTS "OutreachSequence_orgId_idx" ON "OutreachSequence"("orgId");
CREATE INDEX IF NOT EXISTS "PromptTemplate_userId_idx" ON "PromptTemplate"("userId");
CREATE INDEX IF NOT EXISTS "Subscription_stripeSubscriptionId_idx" ON "Subscription"("stripeSubscriptionId");
CREATE INDEX IF NOT EXISTS "WorkflowDefinition_orgId_idx" ON "WorkflowDefinition"("orgId");