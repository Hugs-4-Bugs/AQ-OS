-- NEW-09 (issue #215): onboarding adoption measurement.
-- Additive table only. The (userId, eventType, entityRef) unique index
-- makes recordAdoptionEvent idempotent — event replays are no-ops.
-- Rollback: DROP TABLE "AdoptionEvent";

CREATE TABLE "AdoptionEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "eventType" TEXT NOT NULL,
    "entityRef" TEXT NOT NULL DEFAULT '',
    "metadata" TEXT NOT NULL DEFAULT '{}',
    "occurredAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AdoptionEvent_userId_eventType_entityRef_key" ON "AdoptionEvent"("userId", "eventType", "entityRef");
CREATE INDEX "AdoptionEvent_userId_idx" ON "AdoptionEvent"("userId");
CREATE INDEX "AdoptionEvent_orgId_idx" ON "AdoptionEvent"("orgId");
CREATE INDEX "AdoptionEvent_eventType_idx" ON "AdoptionEvent"("eventType");
