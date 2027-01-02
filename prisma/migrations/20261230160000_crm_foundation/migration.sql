-- NEW-05 (issue #211): CRM foundation — companies, lead↔company
-- associations, custom fields and saved views, plus Lead.customStageId.
-- Additive only. Tenant isolation is enforced in the service layer.
-- Rollback: DROP TABLE "SavedView"; DROP TABLE "CustomFieldValue";
--   DROP TABLE "CustomFieldDefinition"; DROP TABLE "LeadCompany";
--   DROP TABLE "Company"; ALTER TABLE "Lead" DROP COLUMN "customStageId";

CREATE TABLE "Company" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "name" TEXT NOT NULL,
    "domain" TEXT,
    "industry" TEXT,
    "size" TEXT,
    "website" TEXT,
    "phone" TEXT,
    "address" TEXT,
    "notes" TEXT,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
-- Standard Prisma composite unique index first (matches schema.prisma),
-- then partial unique indexes: SQLite treats NULLs as distinct in the
-- composite index, so personal-scope (orgId IS NULL) rows would bypass
-- DB-level duplicate protection without them (NEW-02 precedent).
CREATE UNIQUE INDEX "Company_userId_orgId_name_key" ON "Company"("userId", "orgId", "name");
CREATE UNIQUE INDEX "Company_personal_key" ON "Company"("userId", "orgId", "name") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "Company_workspace_key" ON "Company"("userId", "orgId", "name") WHERE "orgId" IS NOT NULL;
CREATE INDEX "Company_userId_idx" ON "Company"("userId");
CREATE INDEX "Company_orgId_idx" ON "Company"("orgId");
CREATE INDEX "Company_domain_idx" ON "Company"("domain");

CREATE TABLE "LeadCompany" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "leadId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "relationship" TEXT NOT NULL DEFAULT 'contact',
    "title" TEXT,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "LeadCompany_leadId_companyId_key" ON "LeadCompany"("leadId", "companyId");
CREATE INDEX "LeadCompany_leadId_idx" ON "LeadCompany"("leadId");
CREATE INDEX "LeadCompany_companyId_idx" ON "LeadCompany"("companyId");
CREATE INDEX "LeadCompany_userId_idx" ON "LeadCompany"("userId");
CREATE INDEX "LeadCompany_orgId_idx" ON "LeadCompany"("orgId");

CREATE TABLE "CustomFieldDefinition" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "entityType" TEXT NOT NULL,
    "apiName" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "fieldType" TEXT NOT NULL,
    "options" TEXT NOT NULL DEFAULT '[]',
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomFieldDefinition_userId_orgId_entityType_apiName_key" ON "CustomFieldDefinition"("userId", "orgId", "entityType", "apiName");
CREATE UNIQUE INDEX "CustomFieldDefinition_personal_key" ON "CustomFieldDefinition"("userId", "orgId", "entityType", "apiName") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "CustomFieldDefinition_workspace_key" ON "CustomFieldDefinition"("userId", "orgId", "entityType", "apiName") WHERE "orgId" IS NOT NULL;
CREATE INDEX "CustomFieldDefinition_userId_idx" ON "CustomFieldDefinition"("userId");
CREATE INDEX "CustomFieldDefinition_orgId_idx" ON "CustomFieldDefinition"("orgId");
CREATE INDEX "CustomFieldDefinition_entityType_idx" ON "CustomFieldDefinition"("entityType");

CREATE TABLE "CustomFieldValue" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "definitionId" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "value" TEXT,
    "updatedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomFieldValue_definitionId_entityId_key" ON "CustomFieldValue"("definitionId", "entityId");
CREATE INDEX "CustomFieldValue_entityType_entityId_idx" ON "CustomFieldValue"("entityType", "entityId");
CREATE INDEX "CustomFieldValue_definitionId_idx" ON "CustomFieldValue"("definitionId");

CREATE TABLE "SavedView" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "name" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "filters" TEXT NOT NULL DEFAULT '{}',
    "sortBy" TEXT NOT NULL DEFAULT 'createdAt',
    "sortDir" TEXT NOT NULL DEFAULT 'desc',
    "columns" TEXT NOT NULL DEFAULT '[]',
    "isShared" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "SavedView_userId_idx" ON "SavedView"("userId");
CREATE INDEX "SavedView_orgId_idx" ON "SavedView"("orgId");
CREATE INDEX "SavedView_entityType_idx" ON "SavedView"("entityType");

ALTER TABLE "Lead" ADD COLUMN "customStageId" TEXT;
