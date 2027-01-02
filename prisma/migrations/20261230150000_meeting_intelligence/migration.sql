-- NEW-04 (issue #210): meeting intelligence foundation.
-- Additive tables/columns only — no existing data changes.
-- Rollback: DROP TABLE "MeetingIntelligence";
--           DROP INDEX "Task_meetingId_idx";
--           ALTER TABLE "Task" DROP COLUMN "meetingId";

CREATE TABLE "MeetingIntelligence" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "meetingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "researchContext" TEXT,
    "facts" TEXT NOT NULL DEFAULT '{}',
    "nextActions" TEXT NOT NULL DEFAULT '[]',
    "proposedStage" TEXT,
    "stageReasoning" TEXT,
    "confidence" TEXT NOT NULL DEFAULT 'medium',
    "pipelineStatus" TEXT NOT NULL DEFAULT 'pending',
    "confirmedBy" TEXT,
    "confirmedAt" DATETIME,
    "source" TEXT NOT NULL DEFAULT 'notes',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "MeetingIntelligence_meetingId_key" ON "MeetingIntelligence"("meetingId");
CREATE INDEX "MeetingIntelligence_userId_idx" ON "MeetingIntelligence"("userId");
CREATE INDEX "MeetingIntelligence_orgId_idx" ON "MeetingIntelligence"("orgId");
CREATE INDEX "MeetingIntelligence_pipelineStatus_idx" ON "MeetingIntelligence"("pipelineStatus");

ALTER TABLE "Task" ADD COLUMN "meetingId" TEXT;
CREATE INDEX "Task_meetingId_idx" ON "Task"("meetingId");
