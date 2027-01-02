-- Personal AI provider selection. Existing users retain the managed default.
-- API credentials remain in UserAIProvider and are never stored in UserSettings.
ALTER TABLE "UserSettings" ADD COLUMN "aiExecutionMode" TEXT NOT NULL DEFAULT 'managed';
ALTER TABLE "UserSettings" ADD COLUMN "aiByokDefaultProvider" TEXT;
ALTER TABLE "UserSettings" ADD COLUMN "aiByokDefaultModel" TEXT;
