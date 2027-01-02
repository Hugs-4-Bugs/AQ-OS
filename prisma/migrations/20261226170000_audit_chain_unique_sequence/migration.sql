-- Enforce one audit-chain row per sequence across all application instances.
-- Multiple NULL values remain valid for legacy/manual AuditLog rows.
-- If historical duplicates exist, this migration intentionally fails rather
-- than silently rewriting tamper-evident audit history.
DROP INDEX IF EXISTS "AuditLog_sequence_idx";
CREATE UNIQUE INDEX "AuditLog_sequence_key" ON "AuditLog"("sequence");
