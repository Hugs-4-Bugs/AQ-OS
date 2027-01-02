-- NEW-11 (issue #217): enterprise custom objects — definitions, fields
-- and records. Additive tables only. DDL permission (create/drop) is
-- owner/admin-gated in the service layer; apiName is stable once
-- records exist. Marketing automation is NOT implemented here — it is
-- specified in docs/product/enterprise/ENTERPRISE-EXTENSIONS-SPEC.md.
-- Rollback: DROP TABLE "CustomObjectRecord"; DROP TABLE "CustomObjectField";
--           DROP TABLE "CustomObject";

CREATE TABLE "CustomObject" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "apiName" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "labelPlural" TEXT NOT NULL,
    "description" TEXT,
    "primaryField" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "CustomObject_userId_orgId_apiName_key" ON "CustomObject"("userId", "orgId", "apiName");
CREATE UNIQUE INDEX "CustomObject_personal_key" ON "CustomObject"("userId", "orgId", "apiName") WHERE "orgId" IS NULL;
CREATE UNIQUE INDEX "CustomObject_workspace_key" ON "CustomObject"("userId", "orgId", "apiName") WHERE "orgId" IS NOT NULL;
CREATE INDEX "CustomObject_userId_idx" ON "CustomObject"("userId");
CREATE INDEX "CustomObject_orgId_idx" ON "CustomObject"("orgId");

CREATE TABLE "CustomObjectField" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "objectId" TEXT NOT NULL,
    "apiName" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "fieldType" TEXT NOT NULL,
    "options" TEXT NOT NULL DEFAULT '[]',
    "isRequired" BOOLEAN NOT NULL DEFAULT false,
    "validation" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CustomObjectField_objectId_apiName_key" ON "CustomObjectField"("objectId", "apiName");
CREATE INDEX "CustomObjectField_objectId_idx" ON "CustomObjectField"("objectId");

CREATE TABLE "CustomObjectRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "objectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT,
    "dataValues" TEXT NOT NULL DEFAULT '{}',
    "createdBy" TEXT,
    "updatedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE INDEX "CustomObjectRecord_objectId_idx" ON "CustomObjectRecord"("objectId");
CREATE INDEX "CustomObjectRecord_userId_idx" ON "CustomObjectRecord"("userId");
CREATE INDEX "CustomObjectRecord_orgId_idx" ON "CustomObjectRecord"("orgId");
