-- NEW-08 (issue #214): integration framework — connections, sync runs
-- and sync conflicts. Additive tables only; all external side effects
-- go through connector adapters with injected transports (testable).
-- Rollback: DROP TABLE "SyncConflict"; DROP TABLE "SyncRun";
--           DROP TABLE "IntegrationConnection";

CREATE TABLE "IntegrationConnection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "connectorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "credentialsEncrypted" TEXT,
    "config" TEXT NOT NULL DEFAULT '{}',
    "fieldMappings" TEXT NOT NULL DEFAULT '[]',
    "conflictPolicy" TEXT NOT NULL DEFAULT 'manual',
    "syncDirection" TEXT NOT NULL DEFAULT 'pull',
    "lastCursor" TEXT,
    "lastHealth" TEXT NOT NULL DEFAULT '{}',
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "IntegrationConnection_userId_idx" ON "IntegrationConnection"("userId");
CREATE INDEX "IntegrationConnection_orgId_idx" ON "IntegrationConnection"("orgId");
CREATE INDEX "IntegrationConnection_connectorId_idx" ON "IntegrationConnection"("connectorId");
CREATE INDEX "IntegrationConnection_status_idx" ON "IntegrationConnection"("status");

CREATE TABLE "SyncRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "connectionId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "recordsProcessed" INTEGER NOT NULL DEFAULT 0,
    "recordsCreated" INTEGER NOT NULL DEFAULT 0,
    "recordsUpdated" INTEGER NOT NULL DEFAULT 0,
    "recordsSkipped" INTEGER NOT NULL DEFAULT 0,
    "conflictsDetected" INTEGER NOT NULL DEFAULT 0,
    "cursor" TEXT,
    "error" TEXT,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME
);
CREATE INDEX "SyncRun_connectionId_idx" ON "SyncRun"("connectionId");
CREATE INDEX "SyncRun_status_idx" ON "SyncRun"("status");
CREATE INDEX "SyncRun_startedAt_idx" ON "SyncRun"("startedAt");

CREATE TABLE "SyncConflict" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "connectionId" TEXT NOT NULL,
    "runId" TEXT,
    "entityType" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "localId" TEXT,
    "localSnapshot" TEXT,
    "remoteSnapshot" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "resolution" TEXT,
    "resolvedBy" TEXT,
    "resolvedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SyncConflict_connectionId_status_idx" ON "SyncConflict"("connectionId", "status");
CREATE INDEX "SyncConflict_runId_idx" ON "SyncConflict"("runId");
