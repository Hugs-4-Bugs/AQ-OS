// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — NEW-12: Machine-Readable Data Inventory
//
// HONEST EVIDENCE, NOT MARKETING. Every entry below describes a REAL
// Prisma model in prisma/schema.prisma. verifyInventoryIntegrity()
// checks the inventory against the generated Prisma client at runtime,
// so an entry for an invented model FAILS integrity rather than
// shipping a false claim.
//
// Deletion/export paths reference REAL routes that exist in this repo
// (verified by tests). Where no automated path exists, the string says
// so explicitly ([STATUS: GAP]) — gaps are evidence too.
// ═══════════════════════════════════════════════════════════════════

import { Prisma } from '@prisma/client';

// ─── Types ───────────────────────────────────────────────────────────

export type DataCategory =
  | 'pii'
  | 'financial'
  | 'credentials'
  | 'telemetry'
  | 'content'
  | 'system';

export type FieldClassification =
  | 'pii_direct' // directly identifying: email, name, phone
  | 'pii_derived' // quasi-identifying: IP, city, user agent
  | 'sensitive' // secrets: hashes, encrypted credentials, OTP tokens
  | 'internal' // operational, non-personal
  | 'public'; // safe to expose

export type EncryptionAtRest =
  | 'application-level (AES-256-GCM for credential columns)'
  | 'database-level (per deployment)'
  | 'not-required (non-sensitive)';

export interface DataInventoryField {
  name: string;
  classification: FieldClassification;
  note?: string;
}

export interface DataInventoryEntry {
  /** Stable unique id for referencing this entry in evidence/reviews. */
  id: string;
  /** Prisma model name — MUST exist in prisma/schema.prisma. */
  modelName: string;
  categories: DataCategory[];
  /** Field-level classification. Field names MUST exist on the model. */
  fields: DataInventoryField[];
  purpose: string;
  retention: { policy: string; controller: string };
  encryptionAtRest: EncryptionAtRest;
  /** Which existing service/route handles deletion — must be non-empty and honest. */
  deletionPath: string;
  /** Which existing service/route handles export — must be non-empty and honest. */
  exportPath: string;
}

export interface InventoryIntegrityResult {
  ok: boolean;
  errors: string[];
}

// ─── The Inventory ───────────────────────────────────────────────────
// Retention controllers:
//   'data-controller' = AcquisitionOS operator (platform)
//   'data-subject'    = end user (account deletion / export requests)
// Retention policy strings align with src/lib/security/retention-policy-service.ts
// and the pre-existing GDPR engine (src/lib/compliance/retention.ts).

export const DATA_INVENTORY: DataInventoryEntry[] = [
  {
    id: 'user-account',
    modelName: 'User',
    categories: ['pii', 'credentials'],
    fields: [
      { name: 'email', classification: 'pii_direct' },
      { name: 'name', classification: 'pii_direct' },
      { name: 'phone', classification: 'pii_direct', note: 'Optional contact phone.' },
      { name: 'passwordHash', classification: 'sensitive', note: 'bcrypt hash — one-way, never plaintext.' },
      { name: 'googleId', classification: 'pii_derived', note: 'Third-party OAuth subject id.' },
      { name: 'resetOtp', classification: 'sensitive', note: 'Short-lived OTP hash/value used for password reset.' },
      { name: 'loginOtp', classification: 'sensitive', note: 'Short-lived login OTP.' },
      { name: 'magicLinkToken', classification: 'sensitive', note: 'Single-use magic link token.' },
      { name: 'role', classification: 'internal', note: 'RBAC role (see src/lib/rbac.ts).' },
      { name: 'lastLoginAt', classification: 'pii_derived' },
      { name: 'deletedAt', classification: 'internal', note: 'Soft-delete marker set by GDPR deletion.' },
    ],
    purpose: 'Core account record, authentication state and RBAC role for platform users.',
    retention: {
      policy: 'Retained while the account is active. On deletion request the record is anonymized (email/name/phone/credentials nulled) and marked deletedAt; the anonymized row is kept for referential integrity.',
      controller: 'data-subject (via two-step deletion) + platform',
    },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'POST /api/gdpr/delete (two-step confirm, PII anonymization) and POST /api/settings/delete-account (password-confirmed soft delete)',
    exportPath: 'GET /api/gdpr/export (profile subset; secrets excluded) and POST /api/settings/export',
  },
  {
    id: 'user-sessions',
    modelName: 'UserSession',
    categories: ['credentials', 'telemetry'],
    fields: [
      { name: 'refreshToken', classification: 'sensitive', note: 'Opaque refresh token (stored value, rotated). Unique-indexed.' },
      { name: 'ipAddress', classification: 'pii_derived' },
      { name: 'userAgent', classification: 'pii_derived' },
      { name: 'deviceInfo', classification: 'internal' },
      { name: 'expiresAt', classification: 'internal' },
      { name: 'absoluteExpiresAt', classification: 'internal', note: 'Hard 30-day ceiling regardless of activity.' },
    ],
    purpose: 'Server-side session (refresh token) records with device and network context for authentication and session revocation.',
    retention: { policy: '30 days maximum (expiresAt + absoluteExpiresAt ceiling); revoked/deleted on signout and on account deletion (telemetry_events category in the retention catalog).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'POST /api/auth/signout (revocation), POST /api/gdpr/delete (deleteMany), /api/settings/sessions (user session management)',
    exportPath: 'GET /api/gdpr/export (sessions included)',
  },
  {
    id: 'login-history',
    modelName: 'LoginHistory',
    categories: ['telemetry'],
    fields: [
      { name: 'ip', classification: 'pii_derived' },
      { name: 'userAgent', classification: 'pii_derived' },
      { name: 'country', classification: 'pii_derived' },
      { name: 'city', classification: 'pii_derived' },
      { name: 'success', classification: 'internal' },
      { name: 'failReason', classification: 'internal' },
    ],
    purpose: 'Login attempt audit trail (success/failure) for security monitoring and brute-force detection.',
    retention: { policy: '90 days, then anonymized (ip/userAgent/country/city replaced) by the pre-existing GDPR retention engine (src/lib/compliance/retention.ts).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'GET /api/gdpr/export (last 100 rows)',
  },
  {
    id: 'mfa-config',
    modelName: 'MfaConfig',
    categories: ['credentials'],
    fields: [
      { name: 'secret', classification: 'sensitive', note: '[STATUS: GAP] Schema comment says "Encrypted TOTP secret", but /api/auth/mfa/setup currently stores the TOTP secret as-is; at-rest protection is database-level only. Backup codes are hashed.' },
      { name: 'backupCodes', classification: 'sensitive', note: 'JSON array of bcrypt-hashed backup codes — hashes only, plaintext returned once.' },
    ],
    purpose: 'Per-user TOTP MFA configuration enabling mandatory MFA for super_admin operations.',
    retention: { policy: 'Deleted with the account (cascade on user deletion).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'GET /api/gdpr/export (only isEnabled/verifiedAt — secret and codes are never exported)',
  },
  {
    id: 'organizations',
    modelName: 'Organization',
    categories: ['system'],
    fields: [
      { name: 'name', classification: 'internal', note: 'Workspace name — customer-chosen, not personal data by itself.' },
      { name: 'customDomain', classification: 'internal' },
      { name: 'branding', classification: 'internal' },
      { name: 'ownerId', classification: 'internal' },
    ],
    purpose: 'Tenant (workspace) record for multi-tenant isolation of leads, pipelines and communications.',
    retention: { policy: 'Retained while the workspace exists; not covered by an automated workspace-level deletion flow [STATUS: GAP].', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'none — no automated workspace deletion route [STATUS: GAP]; account deletion does not remove organizations',
    exportPath: 'none — not included in GDPR export [STATUS: GAP]',
  },
  {
    id: 'org-members',
    modelName: 'OrgMember',
    categories: ['system'],
    fields: [
      { name: 'role', classification: 'internal', note: 'Workspace role: owner, admin, member, viewer.' },
      { name: 'status', classification: 'internal' },
      { name: 'joinedAt', classification: 'internal' },
    ],
    purpose: 'Workspace membership and least-privilege role assignment (access-review input signal).',
    retention: { policy: 'Retained while membership is active; suspended/deactivated members keep rows for audit.', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'workspace member removal flows (team management routes under /api/settings/team); cascade on user deletion',
    exportPath: 'none — not included in GDPR export [STATUS: GAP]',
  },
  {
    id: 'subscriptions',
    modelName: 'Subscription',
    categories: ['financial'],
    fields: [
      { name: 'plan', classification: 'internal' },
      { name: 'status', classification: 'internal' },
      { name: 'stripeCustomerId', classification: 'sensitive', note: 'Third-party payment provider customer reference (not a secret credential, but account-linking identifier).' },
      { name: 'stripeSubscriptionId', classification: 'sensitive' },
      { name: 'razorpaySubscriptionId', classification: 'sensitive' },
      { name: 'billingCycle', classification: 'internal' },
    ],
    purpose: 'Billing subscription state (plan, status, provider subscription references).',
    retention: { policy: 'PROTECTED — financial records retained ~7 years (2555 days) for tax compliance; never purged by automated retention (see retention-policy-service.ts billing_records).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'none — deliberately retained (legal/financial hold) even after account deletion; PII is anonymized via the User record [documented in POST /api/gdpr/delete retainedData]',
    exportPath: 'GET /api/gdpr/export (subscriptions included)',
  },
  {
    id: 'credits-ledger',
    modelName: 'CreditsLedger',
    categories: ['financial'],
    fields: [
      { name: 'action', classification: 'internal' },
      { name: 'credits', classification: 'internal', note: 'Signed amount (deduct/add).' },
      { name: 'balance', classification: 'internal' },
      { name: 'description', classification: 'internal' },
      { name: 'referenceId', classification: 'internal' },
      { name: 'idempotencyKey', classification: 'internal' },
    ],
    purpose: 'Append-only credit transaction ledger (per-user balance history) with DB-enforced idempotency.',
    retention: { policy: 'PROTECTED — append-only ledger, never purged by automated retention (financial hold; see retention-policy-service.ts billing_records).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'none — deliberately retained (financial hold); rows reference an anonymized user after account deletion',
    exportPath: 'GET /api/gdpr/export (bounded 500 rows)',
  },
  {
    id: 'payment-orders',
    modelName: 'PaymentOrder',
    categories: ['financial'],
    fields: [
      { name: 'provider', classification: 'internal' },
      { name: 'providerOrderId', classification: 'sensitive', note: 'Payment provider order reference.' },
      { name: 'providerPaymentId', classification: 'sensitive' },
      { name: 'amount', classification: 'internal' },
      { name: 'currency', classification: 'internal' },
      { name: 'status', classification: 'internal' },
      { name: 'gstNumber', classification: 'pii_direct', note: 'Indian GST number (tax identifier) when applicable.' },
    ],
    purpose: 'Payment order records for purchases (amount, currency, provider references, tax details).',
    retention: { policy: 'PROTECTED — ~7 years (2555 days) tax hold; never purged by automated retention.', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'none — deliberately retained (legal/tax hold) after account deletion; user PII anonymized',
    exportPath: 'GET /api/gdpr/export (payment orders included)',
  },
  {
    id: 'api-keys',
    modelName: 'ApiKey',
    categories: ['credentials'],
    fields: [
      { name: 'keyHash', classification: 'sensitive', note: 'SHA-256 hash of the full key — plaintext key is NEVER stored.' },
      { name: 'keyPrefix', classification: 'internal', note: 'First 8 chars, safe for display.' },
      { name: 'scopes', classification: 'internal' },
      { name: 'expiresAt', classification: 'internal', note: 'Optional expiry; null = never-expiring (flagged by access-review-service).' },
      { name: 'revokedAt', classification: 'internal' },
    ],
    purpose: 'Public-API credentials for programmatic access; hashed at rest, scope-limited, rate-limited.',
    retention: { policy: 'Retained while active; revoked keys kept for audit trail until account deletion.', controller: 'data-subject (revoke/rotate) + platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'POST /api/settings/api-keys/[id]/revoke (revoke) and rotate (rotation); POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'GET /api/gdpr/export (id/name/prefix/status only — key material never exported)',
  },
  {
    id: 'user-ai-providers',
    modelName: 'UserAIProvider',
    categories: ['credentials'],
    fields: [
      { name: 'encryptedCredential', classification: 'sensitive', note: 'AES-256-GCM encrypted provider API key (src/lib/crypto/encryption.ts encryptCredential).' },
      { name: 'credentialHint', classification: 'internal', note: 'Masked prefix for display (e.g. sk-***X4f2).' },
      { name: 'provider', classification: 'internal', note: 'openai | anthropic | gemini | deepseek | openrouter | z-ai.' },
      { name: 'status', classification: 'internal' },
    ],
    purpose: 'User-supplied AI provider credentials for the bring-your-own-key AI gateway.',
    retention: { policy: 'Retained while the provider connection is active; deleted on account deletion.', controller: 'data-subject' },
    encryptionAtRest: 'application-level (AES-256-GCM for credential columns)',
    deletionPath: 'cascade on user deletion (POST /api/gdpr/delete removes the user record data); per-provider disable via AI provider settings routes',
    exportPath: 'none — credentials are never exported (GET /api/gdpr/export does not include UserAIProvider rows)',
  },
  {
    id: 'email-accounts',
    modelName: 'EmailAccount',
    categories: ['credentials', 'pii'],
    fields: [
      { name: 'gmailEmail', classification: 'pii_direct' },
      { name: 'accessToken', classification: 'sensitive', note: 'OAuth access token, encrypted at rest (src/lib/gmail-oauth-service.ts).' },
      { name: 'refreshToken', classification: 'sensitive', note: 'OAuth refresh token, encrypted at rest.' },
      { name: 'consentGiven', classification: 'internal', note: 'Explicit Gmail-connect consent flag with timestamp.' },
      { name: 'status', classification: 'internal' },
    ],
    purpose: 'Connected Gmail sending accounts (OAuth tokens) for outreach email, with explicit consent tracking.',
    retention: { policy: 'Retained while connected; deleted with the account.', controller: 'data-subject (connect/disconnect)' },
    encryptionAtRest: 'application-level (AES-256-GCM for credential columns)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'GET /api/gdpr/export (gmailEmail, consent flags and status only — tokens excluded)',
  },
  {
    id: 'leads',
    modelName: 'Lead',
    categories: ['pii', 'content'],
    fields: [
      { name: 'businessName', classification: 'internal', note: 'Business (B2B) data, not personal data by itself.' },
      { name: 'ownerName', classification: 'pii_direct' },
      { name: 'email', classification: 'pii_direct' },
      { name: 'phone', classification: 'pii_direct' },
      { name: 'whatsapp', classification: 'pii_direct' },
      { name: 'linkedin', classification: 'pii_direct' },
      { name: 'website', classification: 'internal' },
      { name: 'city', classification: 'pii_derived' },
      { name: 'country', classification: 'pii_derived' },
    ],
    purpose: 'Acquisition prospect records (business contact data) powering pipeline and outreach.',
    retention: { policy: 'Retained while the prospect is in the workspace; deleted by the user via pipeline deletion flows.', controller: 'data-subject' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'lead deletion flows (pipeline UI / leads API routes); account deletion nulls ownership (userId SetNull) [STATUS: GAP — no automated bulk lead purge on account deletion]',
    exportPath: 'GET /api/gdpr/export (leads + analyses + notes + outreach messages, bounded 1000) and POST /api/settings/export',
  },
  {
    id: 'communications',
    modelName: 'Communication',
    categories: ['content', 'pii'],
    fields: [
      { name: 'content', classification: 'pii_direct', note: 'Message body — may contain personal data of prospects.' },
      { name: 'channel', classification: 'internal' },
      { name: 'direction', classification: 'internal' },
      { name: 'messageGeneratedByAI', classification: 'internal', note: 'AI-generation provenance flag.' },
      { name: 'responseSummary', classification: 'internal' },
      { name: 'intent', classification: 'internal' },
    ],
    purpose: 'Outreach/inbound communication content per lead with AI-provenance flags.',
    retention: { policy: '730 days (communications_content category in the retention catalog; purge is dry-run-first and bounded).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'cascade when the parent Lead is deleted (Prisma onDelete: Cascade); no standalone purge route [see retention-policy-service.ts applyRetention]',
    exportPath: 'POST /api/settings/export (communications included)',
  },
  {
    id: 'meetings',
    modelName: 'Meeting',
    categories: ['content', 'pii'],
    fields: [
      { name: 'title', classification: 'internal' },
      { name: 'description', classification: 'pii_direct', note: 'Free-text, may contain personal data.' },
      { name: 'attendees', classification: 'pii_direct', note: 'JSON array of { email, name, status }.' },
      { name: 'notes', classification: 'pii_direct', note: 'Post-meeting notes (source for meeting intelligence).' },
      { name: 'meetingUrl', classification: 'internal' },
      { name: 'recordingUrl', classification: 'internal', note: 'External recording link if the user stores one; no native recording/transcription by design.' },
    ],
    purpose: 'Meeting records (calendar-linked) with notes used for structured meeting intelligence.',
    retention: { policy: 'Retained with the workspace; no automated meeting purge [STATUS: GAP].', controller: 'data-subject' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'meeting deletion flows in the meetings API; account deletion does not cascade Meetings [STATUS: GAP]',
    exportPath: 'none — not included in GET /api/gdpr/export [STATUS: GAP]',
  },
  {
    id: 'meeting-intelligence',
    modelName: 'MeetingIntelligence',
    categories: ['content'],
    fields: [
      { name: 'facts', classification: 'pii_direct', note: 'JSON: outcomes, objections, buying signals — derived from notes.' },
      { name: 'nextActions', classification: 'pii_direct' },
      { name: 'researchContext', classification: 'pii_direct' },
      { name: 'stageReasoning', classification: 'internal' },
      { name: 'confidence', classification: 'internal' },
    ],
    purpose: 'NEW-04 structured meeting intelligence extracted from post-meeting notes (no recording/transcription by design).',
    retention: { policy: '730 days (meeting_intelligence_facts category in the retention catalog).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'cascade on parent Meeting deletion; applyRetention(meeting_intelligence_facts) for bounded bulk purge',
    exportPath: 'none — not included in GET /api/gdpr/export [STATUS: GAP]',
  },
  {
    id: 'email-verification-cache',
    modelName: 'EmailVerification',
    categories: ['telemetry'],
    fields: [
      { name: 'email', classification: 'pii_direct', note: 'Verified prospect email (unique key).' },
      { name: 'status', classification: 'internal' },
      { name: 'provider', classification: 'internal' },
      { name: 'source', classification: 'internal' },
      { name: 'confidence', classification: 'internal' },
      { name: 'checkedAt', classification: 'internal' },
    ],
    purpose: 'Email deliverability verification cache (valid/invalid/risky classification per email).',
    retention: { policy: '90 days from checkedAt (email_verification_cache category; timestamp field checkedAt — the model has no createdAt).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'applyRetention(email_verification_cache) bounded purge; no user-facing route (global cache, not user-scoped)',
    exportPath: 'none — global cache, not included in GDPR export',
  },
  {
    id: 'email-suppression',
    modelName: 'EmailSuppression',
    categories: ['pii'],
    fields: [
      { name: 'email', classification: 'pii_direct' },
      { name: 'reason', classification: 'internal', note: 'unsubscribe | hard_bounce | complaint | manual.' },
      { name: 'source', classification: 'internal' },
      { name: 'orgId', classification: 'internal' },
    ],
    purpose: 'Suppression list (do-not-email) for compliance with unsubscribes, bounces and complaints.',
    retention: { policy: 'Retained deliberately — suppression entries are compliance-relevant and must outlive campaign data.', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'none — deliberately retained (compliance suppression); not deleted by /api/gdpr/delete [documented behavior]',
    exportPath: 'none — not included in GDPR export [STATUS: GAP]',
  },
  {
    id: 'social-drafts',
    modelName: 'SocialDraft',
    categories: ['content'],
    fields: [
      { name: 'content', classification: 'pii_direct', note: 'Draft social copy — may reference prospects.' },
      { name: 'platform', classification: 'internal' },
      { name: 'contentType', classification: 'internal' },
      { name: 'status', classification: 'internal', note: 'DRAFT-ONLY by design: no automated publishing exists.' },
      { name: 'revisionHistory', classification: 'internal' },
    ],
    purpose: 'NEW-03 social draft library (draft/approve/hand-off workflow; no platform publishing by design).',
    retention: { policy: 'Retained with the workspace; no automated purge [STATUS: GAP].', controller: 'data-subject' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'draft deletion flows in the social API; account deletion does not cascade SocialDraft [STATUS: GAP]',
    exportPath: 'none — not included in GET /api/gdpr/export [STATUS: GAP]',
  },
  {
    id: 'ai-chat-history',
    modelName: 'AiChatSession',
    categories: ['content'],
    fields: [
      { name: 'title', classification: 'pii_direct', note: 'User-chosen conversation title.' },
      { name: 'leadContext', classification: 'pii_direct' },
      { name: 'isActive', classification: 'internal' },
    ],
    purpose: 'AI assistant conversation sessions (sales coach). Messages (AiChatMessage) cascade with the session.',
    retention: { policy: '180 days then content anonymized by the pre-existing GDPR retention engine (ai_chat_history category).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany for sessions + messages on account deletion)',
    exportPath: 'GET /api/gdpr/export (sessions with messages included)',
  },
  {
    id: 'audit-log',
    modelName: 'AuditLog',
    categories: ['system', 'telemetry'],
    fields: [
      { name: 'userId', classification: 'internal' },
      { name: 'action', classification: 'internal' },
      { name: 'details', classification: 'internal', note: 'Sanitized JSON — secret patterns redacted before write (src/lib/security/audit-chain.ts).' },
      { name: 'ipAddress', classification: 'pii_derived' },
      { name: 'userAgent', classification: 'pii_derived' },
      { name: 'sequence', classification: 'internal', note: 'Tamper-evident hash-chain position.' },
      { name: 'eventHash', classification: 'internal', note: 'Hash of the canonical event payload.' },
      { name: 'severity', classification: 'internal' },
      { name: 'securityEventType', classification: 'internal' },
    ],
    purpose: 'Tamper-evident security/compliance audit chain (append-only; integrity verifiable via /api/admin/security/audit/verify-integrity).',
    retention: { policy: 'PROTECTED — 365-day stated retention but NEVER purged by automated retention (legal hold; audit_logs is a protected category — hash-chain integrity forbids deletion).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'none — protected by design (hash-chain); no update/delete code path exists in audit-chain.ts',
    exportPath: 'GET /api/gdpr/export (bounded 500 rows for the requesting user); admin access via GET /api/admin/security/audit',
  },
  {
    id: 'sensitive-action-confirmations',
    modelName: 'SensitiveActionConfirmation',
    categories: ['system'],
    fields: [
      { name: 'actionType', classification: 'internal' },
      { name: 'tokenHash', classification: 'sensitive', note: 'SHA-256 hash of the confirmation token — plaintext never stored.' },
      { name: 'status', classification: 'internal' },
      { name: 'expiresAt', classification: 'internal', note: 'Short-lived (5 minutes).' },
    ],
    purpose: 'Step-up confirmation tokens for sensitive admin actions (RBAC assignment, config changes).',
    retention: { policy: 'Short-lived tokens; expired/used rows retained for accountability.', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'none — retained for accountability; no purge route [STATUS: GAP]',
    exportPath: 'admin access via GET /api/admin/security/confirmation (request history); not user-exported',
  },
  {
    id: 'security-alerts',
    modelName: 'SecurityAlert',
    categories: ['telemetry'],
    fields: [
      { name: 'alertType', classification: 'internal' },
      { name: 'ipAddress', classification: 'pii_derived' },
      { name: 'userAgent', classification: 'pii_derived' },
      { name: 'country', classification: 'pii_derived' },
      { name: 'city', classification: 'pii_derived' },
      { name: 'isResolved', classification: 'internal' },
    ],
    purpose: 'Detected security anomalies (suspicious login, new device, impossible travel, brute force).',
    retention: { policy: '365 days; resolved alerts older than the cutoff are IP/UA-archived (never deleted) by the pre-existing retention engine.', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'GET /api/gdpr/export (included); admin view via /api/admin/security/suspicious-activity',
  },
  {
    id: 'known-devices',
    modelName: 'KnownDevice',
    categories: ['telemetry'],
    fields: [
      { name: 'deviceFingerprint', classification: 'pii_derived' },
      { name: 'deviceName', classification: 'pii_derived' },
      { name: 'lastSeenAt', classification: 'internal' },
      { name: 'isTrusted', classification: 'internal' },
    ],
    purpose: 'Known-device fingerprints for new-device login anomaly detection.',
    retention: { policy: 'Retained while the device is trusted; deleted on account deletion.', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'POST /api/gdpr/delete (deleteMany on account deletion)',
    exportPath: 'none — not included in GDPR export [STATUS: GAP]',
  },
  {
    id: 'api-key-usage',
    modelName: 'ApiKeyUsage',
    categories: ['telemetry'],
    fields: [
      { name: 'endpoint', classification: 'internal' },
      { name: 'method', classification: 'internal' },
      { name: 'statusCode', classification: 'internal' },
      { name: 'responseTime', classification: 'internal' },
      { name: 'ipAddress', classification: 'pii_derived' },
    ],
    purpose: 'Public-API usage telemetry (per-key request logs) for monitoring and rate-limit evidence.',
    retention: { policy: '90 days (telemetry_events category in the retention catalog; bounded purge supported).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'applyRetention(telemetry_events) bounded purge; cascade on account deletion (POST /api/gdpr/delete)',
    exportPath: 'none — not included in GDPR export (operational telemetry)',
  },
  {
    id: 'ai-usage-events',
    modelName: 'AiUsageEvent',
    categories: ['telemetry'],
    fields: [
      { name: 'model', classification: 'internal' },
      { name: 'credentialSource', classification: 'internal' },
      { name: 'createdAt', classification: 'internal' },
    ],
    purpose: 'AI usage events (model, source of credentials) for cost attribution and gateway telemetry.',
    retention: { policy: '90 days (telemetry_events category in the retention catalog).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'applyRetention(telemetry_events) bounded purge',
    exportPath: 'none — not included in GDPR export (operational telemetry)',
  },
  {
    id: 'google-calendar-tokens',
    modelName: 'GoogleCalendarToken',
    categories: ['credentials'],
    fields: [
      { name: 'accessToken', classification: 'sensitive', note: 'Encrypted OAuth access token.' },
      { name: 'refreshToken', classification: 'sensitive', note: 'Encrypted OAuth refresh token.' },
      { name: 'tokenExpiry', classification: 'internal' },
    ],
    purpose: 'Google Calendar OAuth tokens for meeting scheduling (per-user, encrypted at rest).',
    retention: { policy: 'Retained while the calendar is connected; deleted with the account.', controller: 'data-subject (connect/disconnect)' },
    encryptionAtRest: 'application-level (AES-256-GCM for credential columns)',
    deletionPath: 'calendar disconnect flows (Google OAuth revoke + delete); not included in /api/gdpr/delete cascade [STATUS: GAP]',
    exportPath: 'none — credentials are never exported',
  },
  {
    id: 'gdpr-requests',
    modelName: 'GdprRequest',
    categories: ['system'],
    fields: [
      { name: 'requestType', classification: 'internal', note: 'access | deletion | portability | rectification.' },
      { name: 'status', classification: 'internal' },
      { name: 'notes', classification: 'sensitive', note: 'Contains a SHA-256 hash of the deletion confirmation code — hash only.' },
      { name: 'completedAt', classification: 'internal' },
    ],
    purpose: 'Data-subject request ledger (export/deletion/consent events) — proof of handling.',
    retention: { policy: 'Retained for compliance evidence (request history outlives the request itself).', controller: 'platform' },
    encryptionAtRest: 'database-level (per deployment)',
    deletionPath: 'none — deliberately retained as compliance evidence of data-subject request handling',
    exportPath: 'GET /api/gdpr/export (gdpr requests included)',
  },
  {
    id: 'data-exports',
    modelName: 'DataExport',
    categories: ['system'],
    fields: [
      { name: 'exportType', classification: 'internal' },
      { name: 'status', classification: 'internal' },
      { name: 'fileUrl', classification: 'internal' },
      { name: 'recordCount', classification: 'internal' },
    ],
    purpose: 'Export job records (GDPR exports, backups) with completion status.',
    retention: { policy: 'Retained as operational history (also used by the backup list route).', controller: 'platform' },
    encryptionAtRest: 'not-required (non-sensitive)',
    deletionPath: 'none — operational records [STATUS: GAP — no automated export-history cleanup]',
    exportPath: 'GET /api/gdpr/export (data export history included)',
  },
];

// ─── Integrity Verification ───────────────────────────────────────────

interface PrismaModelMeta {
  name: string;
  fields: { name: string }[];
}

function getDmmfModels(): PrismaModelMeta[] {
  const dmmf = (Prisma as unknown as { dmmf?: { datamodel?: { models?: PrismaModelMeta[] } } }).dmmf;
  return dmmf?.datamodel?.models ?? [];
}

/**
 * Verify the inventory against the generated Prisma client:
 *  (a) every inventory modelName exists in the Prisma DMMF,
 *  (b) no duplicate entry ids,
 *  (c) every deletionPath/exportPath is non-empty,
 *  (d) bonus rigor: every declared field exists on the declared model.
 * An entry referencing an invented model FAILS integrity — this is what
 * keeps the evidence honest when the schema evolves.
 */
export function verifyInventoryIntegrity(): InventoryIntegrityResult {
  const errors: string[] = [];
  const models = getDmmfModels();

  const modelNames = new Set(models.map((m) => m.name));
  const fieldIndex = new Map<string, Set<string>>();
  for (const model of models) {
    fieldIndex.set(model.name, new Set(model.fields.map((f) => f.name)));
  }

  const seenIds = new Set<string>();

  for (const entry of DATA_INVENTORY) {
    if (!entry.id) {
      errors.push('Entry with empty id');
      continue;
    }
    if (seenIds.has(entry.id)) {
      errors.push(`Duplicate inventory id: ${entry.id}`);
    }
    seenIds.add(entry.id);

    if (!modelNames.has(entry.modelName)) {
      errors.push(`${entry.id}: model "${entry.modelName}" does not exist in the Prisma schema`);
    } else {
      const validFields = fieldIndex.get(entry.modelName) ?? new Set<string>();
      for (const field of entry.fields) {
        if (!validFields.has(field.name)) {
          errors.push(`${entry.id}: field "${field.name}" does not exist on model ${entry.modelName}`);
        }
      }
    }

    if (!entry.deletionPath || entry.deletionPath.trim().length === 0) {
      errors.push(`${entry.id}: deletionPath must be non-empty (use an explicit [STATUS: GAP] string when no path exists)`);
    }
    if (!entry.exportPath || entry.exportPath.trim().length === 0) {
      errors.push(`${entry.id}: exportPath must be non-empty (use an explicit [STATUS: GAP] string when no path exists)`);
    }
    if (!entry.purpose || entry.purpose.trim().length === 0) {
      errors.push(`${entry.id}: purpose must be non-empty`);
    }
    if (!entry.retention?.policy || !entry.retention?.controller) {
      errors.push(`${entry.id}: retention policy and controller are required`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Count of inventory entries by category (summary helper for the evidence pack). */
export function summarizeInventoryByCategory(): Record<DataCategory, number> {
  const summary: Record<DataCategory, number> = {
    pii: 0,
    financial: 0,
    credentials: 0,
    telemetry: 0,
    content: 0,
    system: 0,
  };
  for (const entry of DATA_INVENTORY) {
    for (const category of entry.categories) {
      summary[category] += 1;
    }
  }
  return summary;
}
