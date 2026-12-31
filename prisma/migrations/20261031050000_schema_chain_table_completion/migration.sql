-- ═══════════════════════════════════════════════════════════════════
-- Migration: schema_chain_table_completion (20261031, inserted)
-- Purpose : Repair the migration chain for FRESH databases.
--
--           47 tables declared in schema.prisma (AutopilotRun,
--           AutopilotWorkflow, ProspectPipeline, Task, Meeting, Agent,
--           Analytics*, Support*, ConnectedAccount, ...) were
--           historically created in live databases via `prisma db
--           push` / scripts/apply_autopilot_drift.py and were NEVER
--           captured by any migration. Consequences on a fresh DB:
--             • 20261031110000_autopilotrun_unique_constraints FAILS
--               (no such table: main.AutopilotRun)
--             • 20261230120000_prospect_pipeline_strategy_step FAILS
--               (no such table: ProspectPipeline)
--             • 20261230150000_meeting_intelligence FAILS
--               (no such table: Task)
--           This migration creates every such table BEFORE those
--           migrations run, so the full chain deploys cleanly on an
--           empty database.
--
-- Safety  : 100% ADDITIVE + IDEMPOTENT.
--           - Every statement is CREATE TABLE IF NOT EXISTS /
--             CREATE [UNIQUE] INDEX IF NOT EXISTS. On databases that
--             already have these tables (the historical drift
--             databases) every statement is a no-op.
--           - Columns that a LATER migration adds via ALTER TABLE are
--             deliberately EXCLUDED here so those migrations still
--             apply cleanly on fresh databases:
--               ProspectPipeline.step3bStrategyJson (20261230120000)
--               Task.meetingId                   (20261230150000)
--           - Indexes created by LATER migrations are also excluded:
--               AutopilotRun_idempotencyKey_key / _runKey_key /
--               _correlationId_key (20261031110000)
--               Task_meetingId_idx               (20261230150000)
--           - Consistent with the house convention used by the newest
--             migrations (20261230xxxx): tables are created WITHOUT
--             database-level foreign keys; referential integrity and
--             tenant isolation are enforced in the service layer.
--             Primary keys are inline (no composite PKs among these
--             tables).
-- ═══════════════════════════════════════════════════════════════════
--           Note: AiUsageEvent is NOT recreated here — migration
--           20261229100000_ai_usage_events already creates it (SQLite
--           identifiers are case-insensitive, so its "AIUsageEvent"
--           CREATE TABLE satisfies schema.prisma's "AiUsageEvent").
CREATE TABLE IF NOT EXISTS "AcquisitionCampaign" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "niche" TEXT,
    "country" TEXT,
    "city" TEXT,
    "source" TEXT,
    "channel" TEXT,
    "tone" TEXT,
    "maxLeads" INTEGER,
    "customInstructions" TEXT,
    "errorMessage" TEXT,
    "discoveryJobId" TEXT,
    "autoSend" BOOLEAN NOT NULL DEFAULT false,
    "discovered" INTEGER NOT NULL DEFAULT 0,
    "totalLeads" INTEGER NOT NULL DEFAULT 0,
    "analyzed" INTEGER NOT NULL DEFAULT 0,
    "outreachGenerated" INTEGER NOT NULL DEFAULT 0,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "Agent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "objective" TEXT,
    "classification" TEXT NOT NULL DEFAULT 'custom',
    "systemKey" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'z-ai',
    "model" TEXT NOT NULL DEFAULT 'glm-4.6',
    "modelStrategy" TEXT NOT NULL DEFAULT '{"strategy":"single"}',
    "memoryScopes" TEXT NOT NULL DEFAULT '["agent"]',
    "executionState" TEXT NOT NULL DEFAULT 'idle',
    "toolPermissions" TEXT NOT NULL DEFAULT '{}',
    "permissionCategories" TEXT NOT NULL DEFAULT '["READ","ANALYZE","DRAFT"]',
    "schedule" TEXT NOT NULL DEFAULT '{"type":"none"}',
    "triggers" TEXT NOT NULL DEFAULT '[]',
    "approvalPolicy" TEXT NOT NULL DEFAULT 'approval_required',
    "retryPolicy" TEXT NOT NULL DEFAULT '{"maxRetries":2,"backoffMs":1000}',
    "memoryConfig" TEXT NOT NULL DEFAULT '{"windowSize":20,"maxTokens":4000}',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "maxIterations" INTEGER NOT NULL DEFAULT 25,
    "timeoutMs" INTEGER NOT NULL DEFAULT 300000,
    "totalRuns" INTEGER NOT NULL DEFAULT 0,
    "totalTokensUsed" INTEGER NOT NULL DEFAULT 0,
    "lastRunAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AgentActivity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "toolName" TEXT NOT NULL,
    "invocationId" TEXT,
    "executionId" TEXT,
    "runId" TEXT,
    "leadId" TEXT,
    "input" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "output" TEXT,
    "error" TEXT,
    "fromCache" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AgentApproval" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "input" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "reason" TEXT,
    "context" TEXT,
    "riskLevel" TEXT,
    "expiresAt" DATETIME,
    "proposedAction" TEXT,
    "escalationChannel" TEXT,
    "escalationMessageId" TEXT,
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    "decidedBy" TEXT,
    "decisionNote" TEXT,
    "invocationResult" TEXT
);

CREATE TABLE IF NOT EXISTS "AgentMemory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "tokensUsed" INTEGER NOT NULL DEFAULT 0,
    "runId" TEXT,
    "scope" TEXT NOT NULL DEFAULT 'agent',
    "source" TEXT,
    "freshness" TEXT,
    "confidence" REAL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "accessPolicy" TEXT NOT NULL DEFAULT 'owner',
    "leadId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AgentOperation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "operationType" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "agentId" TEXT,
    "runId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "resultType" TEXT,
    "resultId" TEXT,
    "resultRef" TEXT,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AgentRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "triggerSource" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "executionState" TEXT NOT NULL DEFAULT 'idle',
    "checkpoint" TEXT,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    "durationMs" INTEGER,
    "result" TEXT,
    "error" TEXT,
    "tokensUsed" INTEGER NOT NULL DEFAULT 0,
    "iterationsUsed" INTEGER NOT NULL DEFAULT 0,
    "toolsCalled" INTEGER NOT NULL DEFAULT 0,
    "approvalState" TEXT NOT NULL DEFAULT 'none',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AnalyticsAnomaly" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "category" TEXT,
    "anomalyType" TEXT,
    "severity" TEXT,
    "metricName" TEXT,
    "expectedValue" REAL,
    "actualValue" REAL,
    "deviation" REAL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "resolvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AnalyticsBenchmark" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "category" TEXT,
    "benchmarkType" TEXT,
    "metricName" TEXT,
    "yourValue" REAL,
    "benchmarkValue" REAL,
    "percentile" REAL,
    "comparisonGroup" TEXT,
    "periodStart" DATETIME,
    "periodEnd" DATETIME,
    "dataPoints" INTEGER,
    "metadata" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AnalyticsFormula" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "name" TEXT,
    "description" TEXT,
    "formula" TEXT,
    "variables" TEXT,
    "resultType" TEXT,
    "category" TEXT,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "lastResult" REAL,
    "lastComputedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AnalyticsInsight" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "category" TEXT,
    "insightType" TEXT,
    "title" TEXT,
    "description" TEXT,
    "impact" TEXT,
    "metricName" TEXT,
    "metricBefore" REAL,
    "metricAfter" REAL,
    "changePercent" REAL,
    "dataSource" TEXT,
    "isActionable" BOOLEAN NOT NULL DEFAULT false,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "actionSuggestion" TEXT,
    "validUntil" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AnalyticsPrediction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "category" TEXT,
    "predictionType" TEXT,
    "targetEntityId" TEXT,
    "predictedValue" REAL,
    "actualValue" REAL,
    "confidence" REAL,
    "modelVersion" TEXT,
    "inputData" TEXT,
    "predictionHorizon" TEXT,
    "expiresAt" DATETIME,
    "actualizedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AnalyticsSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "periodStart" DATETIME NOT NULL,
    "periodEnd" DATETIME,
    "metrics" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AutomationCheckpoint" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "invocationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "businessId" TEXT,
    "stepKey" TEXT NOT NULL,
    "stepName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "sequence" INTEGER NOT NULL DEFAULT 0,
    "result" TEXT,
    "error" TEXT,
    "errorCategory" TEXT,
    "waitingCondition" TEXT,
    "nextWakeAt" DATETIME,
    "nextAction" TEXT,
    "claimNonce" TEXT,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AutopilotLead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "autopilotId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DISCOVERED',
    "executionId" TEXT,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AutopilotRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "autopilotId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "trigger" TEXT NOT NULL DEFAULT 'manual',
    "triggerType" TEXT,
    "triggerEventId" TEXT,
    "config" TEXT NOT NULL DEFAULT '{}',
    "runKey" TEXT,
    "idempotencyKey" TEXT,
    "correlationId" TEXT,
    "executionId" TEXT,
    "discovered" INTEGER NOT NULL DEFAULT 0,
    "saved" INTEGER NOT NULL DEFAULT 0,
    "skippedDupes" INTEGER NOT NULL DEFAULT 0,
    "processed" INTEGER NOT NULL DEFAULT 0,
    "executionsCreated" INTEGER NOT NULL DEFAULT 0,
    "leadsCompleted" INTEGER NOT NULL DEFAULT 0,
    "leadsFailed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "leaseOwner" TEXT,
    "leaseExpiresAt" DATETIME,
    "currentAgentKey" TEXT,
    "currentAction" TEXT,
    "currentCheckpoint" TEXT NOT NULL DEFAULT '{}',
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "maxRetries" INTEGER NOT NULL DEFAULT 3,
    "nextRetryAt" DATETIME,
    "waitingCondition" TEXT,
    "nextWakeAt" DATETIME,
    "errorCategory" TEXT,
    "businessId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "AutopilotWorkflow" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "niches" TEXT NOT NULL DEFAULT '[]',
    "geography" TEXT NOT NULL DEFAULT '{}',
    "profileMappings" TEXT NOT NULL DEFAULT '{}',
    "workflowId" TEXT NOT NULL,
    "schedule" TEXT NOT NULL DEFAULT 'daily',
    "lastRunAt" DATETIME,
    "nextRunAt" DATETIME,
    "lastError" TEXT,
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "totalDiscovered" INTEGER NOT NULL DEFAULT 0,
    "totalSaved" INTEGER NOT NULL DEFAULT 0,
    "totalProcessed" INTEGER NOT NULL DEFAULT 0,
    "totalExecutions" INTEGER NOT NULL DEFAULT 0,
    "timezone" TEXT,
    "eventTriggers" TEXT NOT NULL DEFAULT '[]',
    "businessId" TEXT,
    "executionPolicy" TEXT NOT NULL DEFAULT '{}',
    "approvalPolicy" TEXT NOT NULL DEFAULT '{}',
    "permissionsPolicy" TEXT NOT NULL DEFAULT '{}',
    "modelStrategyConfig" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "CalendarWatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "resourceId" TEXT NOT NULL,
    "calendarEmail" TEXT NOT NULL,
    "expiration" DATETIME,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "CompetitorSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "competitorId" TEXT NOT NULL,
    "userId" TEXT,
    "snapshotType" TEXT,
    "seoScore" REAL,
    "socialScore" REAL,
    "pricingModel" TEXT,
    "techStack" TEXT,
    "strengths" TEXT,
    "weaknesses" TEXT,
    "estimatedTraffic" INTEGER,
    "rawData" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "ConnectedAccount" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'business_account',
    "provider" TEXT NOT NULL,
    "accountType" TEXT NOT NULL DEFAULT 'email',
    "accountIdentifier" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'connected',
    "capabilities" TEXT,
    "credentialsEncrypted" TEXT,
    "scopes" TEXT,
    "meta" TEXT,
    "lastValidatedAt" DATETIME,
    "lastError" TEXT,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "CrashReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "errorMessage" TEXT NOT NULL,
    "stackTrace" TEXT,
    "componentName" TEXT,
    "pageUrl" TEXT,
    "userAgent" TEXT,
    "sessionData" JSONB,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "DashboardShare" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "dashboardId" TEXT,
    "userId" TEXT,
    "orgId" TEXT,
    "allowedUsers" TEXT,
    "orgSharing" BOOLEAN NOT NULL DEFAULT false,
    "accessCount" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" DATETIME,
    "lastAccessedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dashboardType" TEXT,
    "shareToken" TEXT,
    "permissions" TEXT,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "DeliveryDeadLetter" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "deliveryId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "recipientId" TEXT,
    "recipientName" TEXT,
    "content" TEXT,
    "errorCategory" TEXT,
    "failureSummary" TEXT NOT NULL,
    "retryCount" INTEGER NOT NULL,
    "maxRetries" INTEGER NOT NULL,
    "originalCreatedAt" DATETIME NOT NULL,
    "deadLetteredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved" BOOLEAN NOT NULL DEFAULT false,
    "resolvedAt" DATETIME,
    "resolutionNote" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "DiscoveredModel" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "displayName" TEXT,
    "source" TEXT NOT NULL DEFAULT 'catalog',
    "contextLength" INTEGER,
    "supportsVision" BOOLEAN NOT NULL DEFAULT false,
    "supportsTools" BOOLEAN NOT NULL DEFAULT false,
    "supportsStructuredOutput" BOOLEAN NOT NULL DEFAULT false,
    "supportsReasoning" BOOLEAN NOT NULL DEFAULT false,
    "inputModalities" TEXT,
    "outputModalities" TEXT,
    "availability" TEXT,
    "lastVerifiedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rawMetadata" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "FeedbackComment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feedbackId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "authorRole" TEXT NOT NULL DEFAULT 'user',
    "content" TEXT NOT NULL,
    "isInternal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "FeedbackReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "ticketNumber" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'medium',
    "priority" TEXT NOT NULL DEFAULT 'medium',
    "status" TEXT NOT NULL DEFAULT 'new',
    "assignedTo" TEXT,
    "pageUrl" TEXT,
    "previousPageUrl" TEXT,
    "navigationHistory" JSONB,
    "userAgent" TEXT,
    "browserName" TEXT,
    "browserVersion" TEXT,
    "osName" TEXT,
    "osVersion" TEXT,
    "screenResolution" TEXT,
    "timezone" TEXT,
    "locale" TEXT,
    "networkType" TEXT,
    "appVersion" TEXT,
    "sessionId" TEXT,
    "lastApiRequests" JSONB,
    "errorLogs" JSONB,
    "stackTrace" TEXT,
    "performanceData" JSONB,
    "attachments" JSONB,
    "tags" JSONB,
    "labels" JSONB,
    "duplicateOf" TEXT,
    "reproSteps" TEXT,
    "expectedBehavior" TEXT,
    "actualBehavior" TEXT,
    "aiClassification" JSONB,
    "aiSeverity" TEXT,
    "aiModule" TEXT,
    "aiDuplicateScore" REAL,
    "resolutionNotes" TEXT,
    "resolvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "FeedbackStatusLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "feedbackId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "changedBy" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "GoogleCalendarToken" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "calendarEmail" TEXT NOT NULL,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "tokenExpiry" DATETIME,
    "scope" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastSyncAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "isConnected" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncedAt" DATETIME
);

CREATE TABLE IF NOT EXISTS "KbArticleFeedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "articleId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "helpful" BOOLEAN NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "KnowledgeBaseArticle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "subcategory" TEXT,
    "summary" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "tags" TEXT,
    "keywords" TEXT,
    "helpfulCount" INTEGER NOT NULL DEFAULT 0,
    "notHelpfulCount" INTEGER NOT NULL DEFAULT 0,
    "published" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "Meeting" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "leadId" TEXT,
    "dealId" TEXT,
    "orgId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "meetingType" TEXT NOT NULL DEFAULT 'video',
    "platform" TEXT NOT NULL DEFAULT 'google_meet',
    "meetingUrl" TEXT,
    "calendarEventId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'scheduled',
    "startDateTime" DATETIME NOT NULL,
    "endDateTime" DATETIME NOT NULL,
    "durationMinutes" INTEGER NOT NULL DEFAULT 30,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "agenda" TEXT,
    "attendees" TEXT NOT NULL DEFAULT '[]',
    "location" TEXT,
    "conferenceData" TEXT,
    "reminders" TEXT NOT NULL DEFAULT '[]',
    "followUpActions" TEXT,
    "actionItems" JSONB,
    "notes" TEXT,
    "recordingUrl" TEXT,
    "createdBy" TEXT NOT NULL DEFAULT 'user',
    "approvalStatus" TEXT NOT NULL DEFAULT 'approved',
    "cancellationReason" TEXT,
    "rescheduledFrom" TEXT,
    "metadata" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "MeetingIntentLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "leadId" TEXT,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT,
    "detectedIntent" TEXT NOT NULL,
    "confidence" REAL NOT NULL DEFAULT 0,
    "originalText" TEXT,
    "suggestedAction" TEXT,
    "status" TEXT NOT NULL DEFAULT 'detected',
    "actionedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "MeetingReminder" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "meetingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "remindAt" DATETIME NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'popup',
    "minutesBefore" INTEGER NOT NULL,
    "sent" BOOLEAN NOT NULL DEFAULT false,
    "sentAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "MessageDelivery" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT,
    "leadId" TEXT,
    "channel" TEXT NOT NULL DEFAULT 'email',
    "provider" TEXT,
    "providerMessageId" TEXT,
    "direction" TEXT NOT NULL DEFAULT 'outbound',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "content" TEXT,
    "contentMetadata" TEXT,
    "recipientId" TEXT,
    "recipientName" TEXT,
    "senderId" TEXT,
    "templateId" TEXT,
    "templateName" TEXT,
    "metadata" TEXT,
    "errorMessage" TEXT,
    "errorCategory" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "maxRetries" INTEGER NOT NULL DEFAULT 3,
    "nextRetryAt" DATETIME,
    "lastRetryAt" DATETIME,
    "sentAt" DATETIME,
    "deliveredAt" DATETIME,
    "readAt" DATETIME,
    "failedAt" DATETIME,
    "deadLettered" BOOLEAN NOT NULL DEFAULT false,
    "deadLetterReason" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "MessageDraft" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "leadId" TEXT,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'email',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "MessageTemplate" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "name" TEXT,
    "channel" TEXT,
    "category" TEXT,
    "subject" TEXT,
    "body" TEXT,
    "variables" TEXT,
    "usageCount" INTEGER NOT NULL DEFAULT 0,
    "isAiGenerated" BOOLEAN NOT NULL DEFAULT false,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "content" TEXT
);

CREATE TABLE IF NOT EXISTS "ModelInvocation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "invocationKey" TEXT NOT NULL,
    "executionId" TEXT,
    "runId" TEXT,
    "leadId" TEXT,
    "stepName" TEXT,
    "actionType" TEXT,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "role" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    "durationMs" INTEGER,
    "result" TEXT,
    "error" TEXT,
    "tokensUsed" INTEGER,
    "userId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "ProspectPipeline" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'idle',
    "currentStep" INTEGER NOT NULL DEFAULT 0,
    "totalSteps" INTEGER NOT NULL DEFAULT 5,
    "stepStatus" TEXT NOT NULL DEFAULT '{}',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "step1ResearchJson" TEXT,
    "step2GapsJson" TEXT,
    "step3MatchJson" TEXT,
    "step4PitchJson" TEXT,
    "step5EmailJson" TEXT,
    "overallScore" REAL,
    "temperature" TEXT,
    "outreachMessageId" TEXT,
    "error" TEXT,
    "startedAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "RagDocument" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT,
    "userId" TEXT,
    "title" TEXT,
    "type" TEXT,
    "content" TEXT,
    "chunkIndex" INTEGER,
    "keywords" TEXT,
    "source" TEXT,
    "metadata" TEXT,
    "tfidfScores" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Report" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT,
    "orgId" TEXT,
    "name" TEXT,
    "description" TEXT,
    "type" TEXT,
    "dashboard" TEXT,
    "filters" TEXT,
    "chartConfig" TEXT,
    "scheduleCron" TEXT,
    "exportFormat" TEXT,
    "lastExportUrl" TEXT,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "lastRunAt" DATETIME,
    "nextRunAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "ResearchJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "depth" TEXT NOT NULL DEFAULT 'deep',
    "leadIds" TEXT NOT NULL DEFAULT '[]',
    "total" INTEGER NOT NULL DEFAULT 0,
    "results" TEXT,
    "completedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "completedAt" DATETIME
);

CREATE TABLE IF NOT EXISTS "SensitiveActionConfirmation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "actionType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestId" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATETIME NOT NULL,
    "usedAt" DATETIME
);

CREATE TABLE IF NOT EXISTS "SupportTicket" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketNumber" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "subcategory" TEXT,
    "subject" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "priority" TEXT NOT NULL DEFAULT 'NORMAL',
    "currentPlan" TEXT,
    "requestedPlan" TEXT,
    "billingCycle" TEXT,
    "assignedTo" TEXT,
    "assignedAt" DATETIME,
    "resolvedAt" DATETIME,
    "closedAt" DATETIME,
    "lastRepliedAt" DATETIME,
    "lastActivityAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" TEXT NOT NULL DEFAULT 'support_center',
    "metadata" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "SupportTicketMessage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "authorRole" TEXT NOT NULL DEFAULT 'user',
    "content" TEXT NOT NULL,
    "isInternal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "SupportTicketStatusLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ticketId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "changedBy" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "Task" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "leadId" TEXT,
    "title" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'medium',
    "status" TEXT NOT NULL DEFAULT 'open',
    "dueAt" DATETIME,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "UserAIProvider" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "encryptedCredential" TEXT NOT NULL,
    "credentialHint" TEXT NOT NULL,
    "modelPreferences" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastValidatedAt" DATETIME,
    "lastValidationError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- ── Indexes ──
CREATE INDEX IF NOT EXISTS "AcquisitionCampaign_status_idx" ON "AcquisitionCampaign"("status");
CREATE INDEX IF NOT EXISTS "AcquisitionCampaign_userId_idx" ON "AcquisitionCampaign"("userId");
CREATE INDEX IF NOT EXISTS "AgentActivity_createdAt_idx" ON "AgentActivity"("createdAt");
CREATE INDEX IF NOT EXISTS "AgentActivity_executionId_idx" ON "AgentActivity"("executionId");
CREATE INDEX IF NOT EXISTS "AgentActivity_invocationId_idx" ON "AgentActivity"("invocationId");
CREATE INDEX IF NOT EXISTS "AgentActivity_leadId_idx" ON "AgentActivity"("leadId");
CREATE INDEX IF NOT EXISTS "AgentActivity_runId_idx" ON "AgentActivity"("runId");
CREATE INDEX IF NOT EXISTS "AgentActivity_toolName_idx" ON "AgentActivity"("toolName");
CREATE INDEX IF NOT EXISTS "AgentActivity_userId_idx" ON "AgentActivity"("userId");
CREATE INDEX IF NOT EXISTS "AgentApproval_agentId_idx" ON "AgentApproval"("agentId");
CREATE INDEX IF NOT EXISTS "AgentApproval_requestedAt_idx" ON "AgentApproval"("requestedAt");
CREATE INDEX IF NOT EXISTS "AgentApproval_runId_idx" ON "AgentApproval"("runId");
CREATE INDEX IF NOT EXISTS "AgentApproval_status_idx" ON "AgentApproval"("status");
CREATE INDEX IF NOT EXISTS "AgentApproval_userId_status_idx" ON "AgentApproval"("userId", "status");
CREATE INDEX IF NOT EXISTS "AgentMemory_agentId_idx" ON "AgentMemory"("agentId");
CREATE INDEX IF NOT EXISTS "AgentMemory_createdAt_idx" ON "AgentMemory"("createdAt");
CREATE INDEX IF NOT EXISTS "AgentMemory_leadId_idx" ON "AgentMemory"("leadId");
CREATE INDEX IF NOT EXISTS "AgentMemory_runId_idx" ON "AgentMemory"("runId");
CREATE INDEX IF NOT EXISTS "AgentMemory_scope_idx" ON "AgentMemory"("scope");
CREATE UNIQUE INDEX IF NOT EXISTS "AgentOperation_fingerprint_key" ON "AgentOperation"("fingerprint");
CREATE INDEX IF NOT EXISTS "AgentOperation_userId_agentId_idx" ON "AgentOperation"("userId", "agentId");
CREATE INDEX IF NOT EXISTS "AgentOperation_userId_operationType_idx" ON "AgentOperation"("userId", "operationType");
CREATE INDEX IF NOT EXISTS "AgentOperation_userId_runId_idx" ON "AgentOperation"("userId", "runId");
CREATE INDEX IF NOT EXISTS "AgentRun_agentId_idx" ON "AgentRun"("agentId");
CREATE INDEX IF NOT EXISTS "AgentRun_createdAt_idx" ON "AgentRun"("createdAt");
CREATE INDEX IF NOT EXISTS "AgentRun_executionState_idx" ON "AgentRun"("executionState");
CREATE INDEX IF NOT EXISTS "AgentRun_status_idx" ON "AgentRun"("status");
CREATE INDEX IF NOT EXISTS "AgentRun_triggerSource_idx" ON "AgentRun"("triggerSource");
CREATE INDEX IF NOT EXISTS "AgentRun_userId_idx" ON "AgentRun"("userId");
CREATE INDEX IF NOT EXISTS "Agent_classification_idx" ON "Agent"("classification");
CREATE INDEX IF NOT EXISTS "Agent_provider_idx" ON "Agent"("provider");
CREATE INDEX IF NOT EXISTS "Agent_status_idx" ON "Agent"("status");
CREATE INDEX IF NOT EXISTS "Agent_userId_idx" ON "Agent"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "Agent_userId_systemKey_key" ON "Agent"("userId", "systemKey");
CREATE INDEX IF NOT EXISTS "AnalyticsAnomaly_userId_idx" ON "AnalyticsAnomaly"("userId");
CREATE INDEX IF NOT EXISTS "AnalyticsBenchmark_userId_idx" ON "AnalyticsBenchmark"("userId");
CREATE INDEX IF NOT EXISTS "AnalyticsFormula_userId_idx" ON "AnalyticsFormula"("userId");
CREATE INDEX IF NOT EXISTS "AnalyticsInsight_userId_idx" ON "AnalyticsInsight"("userId");
CREATE INDEX IF NOT EXISTS "AnalyticsPrediction_userId_idx" ON "AnalyticsPrediction"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "AnalyticsSnapshot_userId_category_period_periodStart_key" ON "AnalyticsSnapshot"("userId", "category", "period", "periodStart");
CREATE INDEX IF NOT EXISTS "AnalyticsSnapshot_userId_idx" ON "AnalyticsSnapshot"("userId");
CREATE INDEX IF NOT EXISTS "AutomationCheckpoint_invocationId_sequence_idx" ON "AutomationCheckpoint"("invocationId", "sequence");
CREATE INDEX IF NOT EXISTS "AutomationCheckpoint_invocationId_status_idx" ON "AutomationCheckpoint"("invocationId", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "AutomationCheckpoint_invocationId_stepKey_key" ON "AutomationCheckpoint"("invocationId", "stepKey");
CREATE INDEX IF NOT EXISTS "AutomationCheckpoint_status_nextWakeAt_idx" ON "AutomationCheckpoint"("status", "nextWakeAt");
CREATE INDEX IF NOT EXISTS "AutomationCheckpoint_userId_businessId_idx" ON "AutomationCheckpoint"("userId", "businessId");
CREATE UNIQUE INDEX IF NOT EXISTS "AutopilotLead_autopilotId_leadId_key" ON "AutopilotLead"("autopilotId", "leadId");
CREATE INDEX IF NOT EXISTS "AutopilotLead_runId_idx" ON "AutopilotLead"("runId");
CREATE INDEX IF NOT EXISTS "AutopilotLead_userId_idx" ON "AutopilotLead"("userId");
CREATE INDEX IF NOT EXISTS "AutopilotRun_autopilotId_idx" ON "AutopilotRun"("autopilotId");
CREATE INDEX IF NOT EXISTS "AutopilotRun_createdAt_idx" ON "AutopilotRun"("createdAt");
CREATE INDEX IF NOT EXISTS "AutopilotRun_executionId_idx" ON "AutopilotRun"("executionId");
CREATE INDEX IF NOT EXISTS "AutopilotRun_status_idx" ON "AutopilotRun"("status");
CREATE INDEX IF NOT EXISTS "AutopilotRun_status_leaseExpiresAt_idx" ON "AutopilotRun"("status", "leaseExpiresAt");
CREATE INDEX IF NOT EXISTS "AutopilotRun_status_nextWakeAt_idx" ON "AutopilotRun"("status", "nextWakeAt");
CREATE INDEX IF NOT EXISTS "AutopilotRun_triggerEventId_idx" ON "AutopilotRun"("triggerEventId");
CREATE INDEX IF NOT EXISTS "AutopilotRun_userId_businessId_idx" ON "AutopilotRun"("userId", "businessId");
CREATE INDEX IF NOT EXISTS "AutopilotRun_userId_idx" ON "AutopilotRun"("userId");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_businessId_idx" ON "AutopilotWorkflow"("businessId");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_nextRunAt_idx" ON "AutopilotWorkflow"("nextRunAt");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_status_idx" ON "AutopilotWorkflow"("status");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_status_nextRunAt_idx" ON "AutopilotWorkflow"("status", "nextRunAt");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_userId_idx" ON "AutopilotWorkflow"("userId");
CREATE INDEX IF NOT EXISTS "AutopilotWorkflow_workflowId_idx" ON "AutopilotWorkflow"("workflowId");
CREATE INDEX IF NOT EXISTS "CalendarWatch_channelId_idx" ON "CalendarWatch"("channelId");
CREATE INDEX IF NOT EXISTS "CalendarWatch_userId_idx" ON "CalendarWatch"("userId");
CREATE INDEX IF NOT EXISTS "CompetitorSnapshot_competitorId_idx" ON "CompetitorSnapshot"("competitorId");
CREATE UNIQUE INDEX IF NOT EXISTS "ConnectedAccount_userId_provider_accountIdentifier_key" ON "ConnectedAccount"("userId", "provider", "accountIdentifier");
CREATE INDEX IF NOT EXISTS "ConnectedAccount_userId_provider_idx" ON "ConnectedAccount"("userId", "provider");
CREATE INDEX IF NOT EXISTS "ConnectedAccount_userId_status_idx" ON "ConnectedAccount"("userId", "status");
CREATE INDEX IF NOT EXISTS "CrashReport_createdAt_idx" ON "CrashReport"("createdAt");
CREATE INDEX IF NOT EXISTS "CrashReport_errorMessage_idx" ON "CrashReport"("errorMessage");
CREATE INDEX IF NOT EXISTS "CrashReport_resolved_idx" ON "CrashReport"("resolved");
CREATE INDEX IF NOT EXISTS "CrashReport_userId_idx" ON "CrashReport"("userId");
CREATE INDEX IF NOT EXISTS "DashboardShare_dashboardId_idx" ON "DashboardShare"("dashboardId");
CREATE INDEX IF NOT EXISTS "DeliveryDeadLetter_channel_idx" ON "DeliveryDeadLetter"("channel");
CREATE INDEX IF NOT EXISTS "DeliveryDeadLetter_deadLetteredAt_idx" ON "DeliveryDeadLetter"("deadLetteredAt");
CREATE UNIQUE INDEX IF NOT EXISTS "DeliveryDeadLetter_deliveryId_key" ON "DeliveryDeadLetter"("deliveryId");
CREATE INDEX IF NOT EXISTS "DeliveryDeadLetter_errorCategory_idx" ON "DeliveryDeadLetter"("errorCategory");
CREATE INDEX IF NOT EXISTS "DeliveryDeadLetter_resolved_idx" ON "DeliveryDeadLetter"("resolved");
CREATE INDEX IF NOT EXISTS "DeliveryDeadLetter_userId_idx" ON "DeliveryDeadLetter"("userId");
CREATE INDEX IF NOT EXISTS "DiscoveredModel_availability_idx" ON "DiscoveredModel"("availability");
CREATE INDEX IF NOT EXISTS "DiscoveredModel_provider_idx" ON "DiscoveredModel"("provider");
CREATE INDEX IF NOT EXISTS "DiscoveredModel_userId_provider_idx" ON "DiscoveredModel"("userId", "provider");
CREATE UNIQUE INDEX IF NOT EXISTS "DiscoveredModel_userId_provider_modelId_key" ON "DiscoveredModel"("userId", "provider", "modelId");
CREATE INDEX IF NOT EXISTS "FeedbackComment_authorId_idx" ON "FeedbackComment"("authorId");
CREATE INDEX IF NOT EXISTS "FeedbackComment_feedbackId_idx" ON "FeedbackComment"("feedbackId");
CREATE INDEX IF NOT EXISTS "FeedbackReport_assignedTo_idx" ON "FeedbackReport"("assignedTo");
CREATE INDEX IF NOT EXISTS "FeedbackReport_createdAt_idx" ON "FeedbackReport"("createdAt");
CREATE INDEX IF NOT EXISTS "FeedbackReport_priority_idx" ON "FeedbackReport"("priority");
CREATE INDEX IF NOT EXISTS "FeedbackReport_severity_idx" ON "FeedbackReport"("severity");
CREATE INDEX IF NOT EXISTS "FeedbackReport_status_idx" ON "FeedbackReport"("status");
CREATE UNIQUE INDEX IF NOT EXISTS "FeedbackReport_ticketNumber_key" ON "FeedbackReport"("ticketNumber");
CREATE INDEX IF NOT EXISTS "FeedbackReport_type_idx" ON "FeedbackReport"("type");
CREATE INDEX IF NOT EXISTS "FeedbackReport_userId_idx" ON "FeedbackReport"("userId");
CREATE INDEX IF NOT EXISTS "FeedbackStatusLog_feedbackId_idx" ON "FeedbackStatusLog"("feedbackId");
CREATE INDEX IF NOT EXISTS "GoogleCalendarToken_calendarEmail_idx" ON "GoogleCalendarToken"("calendarEmail");
CREATE INDEX IF NOT EXISTS "GoogleCalendarToken_status_idx" ON "GoogleCalendarToken"("status");
CREATE INDEX IF NOT EXISTS "GoogleCalendarToken_userId_idx" ON "GoogleCalendarToken"("userId");
CREATE INDEX IF NOT EXISTS "KbArticleFeedback_articleId_idx" ON "KbArticleFeedback"("articleId");
CREATE UNIQUE INDEX IF NOT EXISTS "KbArticleFeedback_articleId_userId_key" ON "KbArticleFeedback"("articleId", "userId");
CREATE INDEX IF NOT EXISTS "KnowledgeBaseArticle_category_idx" ON "KnowledgeBaseArticle"("category");
CREATE INDEX IF NOT EXISTS "KnowledgeBaseArticle_published_idx" ON "KnowledgeBaseArticle"("published");
CREATE UNIQUE INDEX IF NOT EXISTS "KnowledgeBaseArticle_slug_key" ON "KnowledgeBaseArticle"("slug");
CREATE INDEX IF NOT EXISTS "KnowledgeBaseArticle_sortOrder_idx" ON "KnowledgeBaseArticle"("sortOrder");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_createdAt_idx" ON "MeetingIntentLog"("createdAt");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_detectedIntent_idx" ON "MeetingIntentLog"("detectedIntent");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_leadId_idx" ON "MeetingIntentLog"("leadId");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_orgId_idx" ON "MeetingIntentLog"("orgId");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_status_idx" ON "MeetingIntentLog"("status");
CREATE INDEX IF NOT EXISTS "MeetingIntentLog_userId_idx" ON "MeetingIntentLog"("userId");
CREATE INDEX IF NOT EXISTS "MeetingReminder_meetingId_idx" ON "MeetingReminder"("meetingId");
CREATE INDEX IF NOT EXISTS "MeetingReminder_remindAt_idx" ON "MeetingReminder"("remindAt");
CREATE INDEX IF NOT EXISTS "MeetingReminder_sent_idx" ON "MeetingReminder"("sent");
CREATE INDEX IF NOT EXISTS "MeetingReminder_userId_idx" ON "MeetingReminder"("userId");
CREATE INDEX IF NOT EXISTS "Meeting_calendarEventId_idx" ON "Meeting"("calendarEventId");
CREATE INDEX IF NOT EXISTS "Meeting_createdBy_idx" ON "Meeting"("createdBy");
CREATE INDEX IF NOT EXISTS "Meeting_dealId_idx" ON "Meeting"("dealId");
CREATE INDEX IF NOT EXISTS "Meeting_leadId_idx" ON "Meeting"("leadId");
CREATE INDEX IF NOT EXISTS "Meeting_orgId_idx" ON "Meeting"("orgId");
CREATE INDEX IF NOT EXISTS "Meeting_platform_idx" ON "Meeting"("platform");
CREATE INDEX IF NOT EXISTS "Meeting_startDateTime_idx" ON "Meeting"("startDateTime");
CREATE INDEX IF NOT EXISTS "Meeting_status_idx" ON "Meeting"("status");
CREATE INDEX IF NOT EXISTS "Meeting_userId_idx" ON "Meeting"("userId");
CREATE INDEX IF NOT EXISTS "Meeting_userId_status_idx" ON "Meeting"("userId", "status");
CREATE INDEX IF NOT EXISTS "MessageDelivery_channel_idx" ON "MessageDelivery"("channel");
CREATE INDEX IF NOT EXISTS "MessageDelivery_conversationId_idx" ON "MessageDelivery"("conversationId");
CREATE INDEX IF NOT EXISTS "MessageDelivery_createdAt_idx" ON "MessageDelivery"("createdAt");
CREATE INDEX IF NOT EXISTS "MessageDelivery_deadLettered_idx" ON "MessageDelivery"("deadLettered");
CREATE INDEX IF NOT EXISTS "MessageDelivery_direction_idx" ON "MessageDelivery"("direction");
CREATE INDEX IF NOT EXISTS "MessageDelivery_leadId_idx" ON "MessageDelivery"("leadId");
CREATE UNIQUE INDEX IF NOT EXISTS "MessageDelivery_providerMessageId_key" ON "MessageDelivery"("providerMessageId");
CREATE INDEX IF NOT EXISTS "MessageDelivery_status_idx" ON "MessageDelivery"("status");
CREATE INDEX IF NOT EXISTS "MessageDelivery_status_nextRetryAt_idx" ON "MessageDelivery"("status", "nextRetryAt");
CREATE INDEX IF NOT EXISTS "MessageDelivery_templateName_idx" ON "MessageDelivery"("templateName");
CREATE INDEX IF NOT EXISTS "MessageDelivery_userId_idx" ON "MessageDelivery"("userId");
CREATE INDEX IF NOT EXISTS "MessageDelivery_userId_status_idx" ON "MessageDelivery"("userId", "status");
CREATE INDEX IF NOT EXISTS "MessageDraft_createdAt_idx" ON "MessageDraft"("createdAt");
CREATE INDEX IF NOT EXISTS "MessageDraft_leadId_idx" ON "MessageDraft"("leadId");
CREATE INDEX IF NOT EXISTS "MessageDraft_status_idx" ON "MessageDraft"("status");
CREATE INDEX IF NOT EXISTS "MessageDraft_userId_idx" ON "MessageDraft"("userId");
CREATE INDEX IF NOT EXISTS "MessageTemplate_userId_idx" ON "MessageTemplate"("userId");
CREATE INDEX IF NOT EXISTS "ModelInvocation_executionId_idx" ON "ModelInvocation"("executionId");
CREATE UNIQUE INDEX IF NOT EXISTS "ModelInvocation_invocationKey_key" ON "ModelInvocation"("invocationKey");
CREATE INDEX IF NOT EXISTS "ModelInvocation_leadId_idx" ON "ModelInvocation"("leadId");
CREATE INDEX IF NOT EXISTS "ModelInvocation_runId_idx" ON "ModelInvocation"("runId");
CREATE INDEX IF NOT EXISTS "ModelInvocation_status_idx" ON "ModelInvocation"("status");
CREATE INDEX IF NOT EXISTS "ModelInvocation_userId_idx" ON "ModelInvocation"("userId");
CREATE INDEX IF NOT EXISTS "ProspectPipeline_leadId_createdAt_idx" ON "ProspectPipeline"("leadId", "createdAt");
CREATE INDEX IF NOT EXISTS "ProspectPipeline_status_idx" ON "ProspectPipeline"("status");
CREATE INDEX IF NOT EXISTS "ProspectPipeline_userId_createdAt_idx" ON "ProspectPipeline"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "RagDocument_leadId_idx" ON "RagDocument"("leadId");
CREATE INDEX IF NOT EXISTS "Report_userId_idx" ON "Report"("userId");
CREATE INDEX IF NOT EXISTS "ResearchJob_userId_status_idx" ON "ResearchJob"("userId", "status");
CREATE INDEX IF NOT EXISTS "SensitiveActionConfirmation_actionType_idx" ON "SensitiveActionConfirmation"("actionType");
CREATE INDEX IF NOT EXISTS "SensitiveActionConfirmation_adminId_idx" ON "SensitiveActionConfirmation"("adminId");
CREATE INDEX IF NOT EXISTS "SensitiveActionConfirmation_expiresAt_idx" ON "SensitiveActionConfirmation"("expiresAt");
CREATE INDEX IF NOT EXISTS "SensitiveActionConfirmation_status_idx" ON "SensitiveActionConfirmation"("status");
CREATE UNIQUE INDEX IF NOT EXISTS "SensitiveActionConfirmation_tokenHash_key" ON "SensitiveActionConfirmation"("tokenHash");
CREATE INDEX IF NOT EXISTS "SupportTicketMessage_authorId_idx" ON "SupportTicketMessage"("authorId");
CREATE INDEX IF NOT EXISTS "SupportTicketMessage_ticketId_createdAt_idx" ON "SupportTicketMessage"("ticketId", "createdAt");
CREATE INDEX IF NOT EXISTS "SupportTicketMessage_ticketId_idx" ON "SupportTicketMessage"("ticketId");
CREATE INDEX IF NOT EXISTS "SupportTicketStatusLog_ticketId_idx" ON "SupportTicketStatusLog"("ticketId");
CREATE INDEX IF NOT EXISTS "SupportTicket_assignedTo_idx" ON "SupportTicket"("assignedTo");
CREATE INDEX IF NOT EXISTS "SupportTicket_category_idx" ON "SupportTicket"("category");
CREATE INDEX IF NOT EXISTS "SupportTicket_createdAt_idx" ON "SupportTicket"("createdAt");
CREATE INDEX IF NOT EXISTS "SupportTicket_priority_idx" ON "SupportTicket"("priority");
CREATE INDEX IF NOT EXISTS "SupportTicket_status_idx" ON "SupportTicket"("status");
CREATE INDEX IF NOT EXISTS "SupportTicket_status_priority_idx" ON "SupportTicket"("status", "priority");
CREATE UNIQUE INDEX IF NOT EXISTS "SupportTicket_ticketNumber_key" ON "SupportTicket"("ticketNumber");
CREATE INDEX IF NOT EXISTS "SupportTicket_userId_idx" ON "SupportTicket"("userId");
CREATE INDEX IF NOT EXISTS "SupportTicket_userId_status_idx" ON "SupportTicket"("userId", "status");
CREATE INDEX IF NOT EXISTS "Task_dueAt_idx" ON "Task"("dueAt");
CREATE INDEX IF NOT EXISTS "Task_leadId_idx" ON "Task"("leadId");
CREATE INDEX IF NOT EXISTS "Task_status_idx" ON "Task"("status");
CREATE INDEX IF NOT EXISTS "Task_userId_idx" ON "Task"("userId");
CREATE INDEX IF NOT EXISTS "UserAIProvider_provider_idx" ON "UserAIProvider"("provider");
CREATE INDEX IF NOT EXISTS "UserAIProvider_status_idx" ON "UserAIProvider"("status");
CREATE INDEX IF NOT EXISTS "UserAIProvider_userId_idx" ON "UserAIProvider"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "UserAIProvider_userId_provider_key" ON "UserAIProvider"("userId", "provider");

-- ────────────────────────────────────────────────────────────────
-- Chain-only tables: on fresh databases these are created by earlier
-- chain migrations (20260520164305 / 20261031000000). On EXISTING drift
-- databases (schema built via `db push`, e.g. the local custom.db)
-- they may not exist at all, so their creation is repeated here with
-- IF NOT EXISTS and their schema-declared indexes follow below.

CREATE TABLE IF NOT EXISTS "AgentEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "correlationId" TEXT,
    "payload" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "processedAt" DATETIME,
    "source" TEXT,
    "executionId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "maxRetries" INTEGER NOT NULL DEFAULT 3,
    "error" TEXT,
    "idempotencyKey" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "DailyOutreachUsage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "dateKey" TEXT NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS "ExecutionActivity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runId" TEXT,
    "executionId" TEXT,
    "leadId" TEXT,
    "userId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "detail" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "AgentEvent_idempotencyKey_key" ON "AgentEvent"("idempotencyKey");
CREATE INDEX IF NOT EXISTS "AgentEvent_status_createdAt_idx" ON "AgentEvent"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "AgentEvent_userId_eventType_idx" ON "AgentEvent"("userId", "eventType");
CREATE INDEX IF NOT EXISTS "AgentEvent_userId_status_idx" ON "AgentEvent"("userId", "status");
CREATE INDEX IF NOT EXISTS "DailyOutreachUsage_dateKey_idx" ON "DailyOutreachUsage"("dateKey");
CREATE INDEX IF NOT EXISTS "DailyOutreachUsage_userId_idx" ON "DailyOutreachUsage"("userId");
CREATE INDEX IF NOT EXISTS "ExecutionActivity_createdAt_idx" ON "ExecutionActivity"("createdAt");
