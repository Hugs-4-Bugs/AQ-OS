-- Durable provider/model usage telemetry. No provider price is inferred.
CREATE TABLE "AIUsageEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "requestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "credentialSource" TEXT NOT NULL,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "latencyMs" INTEGER NOT NULL DEFAULT 0,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "success" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AIUsageEvent_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User" ("id")
      ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AIUsageEvent_requestId_key" ON "AIUsageEvent"("requestId");
CREATE INDEX "AIUsageEvent_userId_createdAt_idx" ON "AIUsageEvent"("userId", "createdAt");
CREATE INDEX "AIUsageEvent_provider_model_idx" ON "AIUsageEvent"("provider", "model");
CREATE INDEX "AIUsageEvent_action_idx" ON "AIUsageEvent"("action");
CREATE INDEX "AIUsageEvent_credentialSource_createdAt_idx" ON "AIUsageEvent"("credentialSource", "createdAt");
