-- ═══════════════════════════════════════════════════════════════════
-- Migration: workspace_provider_credentials (2027-01-01)
-- Purpose : Phase 2 (#151) — workspace-level provider credential and
--           budget control plane.
--
--           WorkspaceProviderCredential: workspace-scoped BYOK storage
--           for non-AI provider integrations (Apollo, MillionVerifier,
--           Hunter, Companies House). AES-256-GCM at the application
--           layer; only masked hints are ever projected through APIs.
--
--           ProviderBudgetConfig: per-workspace provider enablement +
--           monthly request ceiling enforced by the central pre-call
--           guard (assertProviderCallAllowed).
--
-- Safety  : 100% ADDITIVE.
--           - Two new tables. No DROP, no RENAME, no data modification.
--           - No foreign keys (tenant isolation enforced in the service
--             layer, matching the established house pattern).
-- ═══════════════════════════════════════════════════════════════════

-- CreateTable
CREATE TABLE "WorkspaceProviderCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orgId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "encryptedCredential" TEXT NOT NULL,
    "credentialHint" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastValidatedAt" DATETIME,
    "lastValidationError" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ProviderBudgetConfig" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "orgId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "monthlyLimit" INTEGER,
    "updatedById" TEXT,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceProviderCredential_orgId_provider_key" ON "WorkspaceProviderCredential"("orgId", "provider");

-- CreateIndex
CREATE INDEX "WorkspaceProviderCredential_orgId_idx" ON "WorkspaceProviderCredential"("orgId");

-- CreateIndex
CREATE INDEX "WorkspaceProviderCredential_provider_idx" ON "WorkspaceProviderCredential"("provider");

-- CreateIndex
CREATE INDEX "WorkspaceProviderCredential_status_idx" ON "WorkspaceProviderCredential"("status");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderBudgetConfig_orgId_provider_key" ON "ProviderBudgetConfig"("orgId", "provider");

-- CreateIndex
CREATE INDEX "ProviderBudgetConfig_orgId_idx" ON "ProviderBudgetConfig"("orgId");

-- CreateIndex
CREATE INDEX "ProviderBudgetConfig_provider_idx" ON "ProviderBudgetConfig"("provider");
