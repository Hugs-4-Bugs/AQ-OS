// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — NEW-12: Enterprise Evidence Pack (honest claims engine)
//
// This module assembles the customer-facing evidence pack for larger-
// buyer security reviews. Core principle: EVERY claim maps to a file
// that is verified to exist at pack-build time (fs.existsSync relative
// to the repo root). Files that cannot be verified are omitted with an
// explicit reason — no aspirational statements.
//
// CERTIFICATION READINESS IS NEVER REPRESENTED AS CERTIFICATION.
// The exact disclaimer string below appears in the pack and in every
// route that returns it.
// ═══════════════════════════════════════════════════════════════════

import * as fs from 'fs';
import * as path from 'path';
import { verifyInventoryIntegrity, DATA_INVENTORY } from '@/lib/security/data-inventory';
import { getRetentionPolicyList } from '@/lib/security/retention-policy-service';
import type { AccessReviewResult } from '@/lib/security/access-review-service';

// ─── Canonical disclosure texts ──────────────────────────────────────

export const ENTERPRISE_READINESS_DISCLOSURES = {
  /** The exact readiness-not-certification statement. Used everywhere. */
  readinessNotCertification:
    'NOT A CERTIFICATION: AcquisitionOS has NOT obtained SOC 2, ISO 27001, or GDPR certification, and no third-party auditor has issued any security certification for this product. This evidence pack describes implemented technical and organizational controls only ("readiness"), which is distinct from certification. Do not represent AcquisitionOS as SOC 2, ISO 27001, or GDPR certified.',
  /**
   * Honest encryption-in-transit posture: TLS is terminated at the
   * deployment perimeter (platform/proxy), not by application code.
   */
  encryptionInTransit:
    'Encryption in transit (HTTPS/TLS) is provided and terminated at the deployment perimeter (e.g. Vercel, or a reverse proxy such as Caddy/nginx in self-hosted deployments). The application itself does not terminate TLS; it enforces complementary in-app controls (secure cookies, CSRF origin checks, strict security headers, CORS allowlists). No claim is made about specific TLS versions or cipher suites — those are deployment-level properties.',
  /**
   * Honest encryption-at-rest posture, matching what the code actually
   * does (src/lib/crypto/encryption.ts — AES-256-GCM for credential
   * columns only). No full-disk-encryption claim.
   */
  encryptionAtRest:
    'Encryption at rest: APPLICATION-LEVEL AES-256-GCM is applied to user AI provider API keys (UserAIProvider.encryptedCredential), Gmail OAuth tokens (EmailAccount) and Google Calendar tokens, via src/lib/crypto/encryption.ts. MFA TOTP secrets are stored database-level only (documented gap). All other data is protected at the DATABASE level per deployment (e.g. cloud volume/database encryption where the deployment provides it). NO full-disk encryption claim is made — that is a deployment responsibility.',
  /**
   * Subprocessor/vendor disclosure: configurable integrations, no
   * invented company registry.
   */
  subprocessorsAndVendors:
    'AcquisitionOS processes data through user-configured third-party integrations rather than hard-wired subprocessors: AI providers (OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Z.ai — bring-your-own-key, credentials stored AES-256-GCM encrypted, calls made only when the user connects a provider), email sending via the user\'s Gmail (Google OAuth with explicit consent), Google Calendar for meeting scheduling, and optional Telegram/WhatsApp notification channels. No central subprocessor register with signed DPAs is maintained [STATUS: GAP]. A per-user data processing agreement flow exists at /api/gdpr/dpa.',
  /** Data-subject rights paths reference REAL routes in this repo. */
  dataSubjectRights:
    'Data-subject rights are exercised through existing product routes: export via GET /api/gdpr/export (full JSON export, 24h rate limit) and POST /api/settings/export; deletion via POST /api/gdpr/delete (two-step, 24h confirmation window, PII anonymization with financial records retained under legal hold) and POST /api/settings/delete-account (password-confirmed soft delete); consent management via GET/POST /api/gdpr/consent; retention policies via GET /api/gdpr/retention. AI processing is consent-gated (ai_processing purpose) and fails closed when consent is not granted.',
  /** Incident response summary referencing the REAL runbook. */
  incidentResponse:
    'An incident response plan exists at docs/security/INCIDENT-RESPONSE-PLAN.md (severity levels SEV-1..SEV-4, roles, escalation, timelines) with operational runbooks under docs/runbooks/ and disaster-recovery procedures in docs/DISASTER_RECOVERY.md. Vulnerability reporting follows SECURITY.md (private reporting via GitHub Security Advisories; coordinated disclosure). No 24/7 SOC or external incident-response retainer is claimed [STATUS: GAP].',
} as const;

/** The exact certifications statement (tested verbatim). */
export const CERTIFICATIONS_STATEMENT =
  'NONE — this product has no SOC 2 / ISO 27001 / GDPR certification; this pack describes implemented controls only';

// ─── Types ────────────────────────────────────────────────────────────

export interface EvidenceControlItem {
  what: string;
  /** Repo-relative file paths verified to exist at pack build time. */
  evidence: string[];
}

export interface EvidenceControlArea {
  area: string;
  implemented: EvidenceControlItem[];
}

export interface NotImplementedItem {
  what: string;
  honestReason: string;
}

export interface EnterpriseEvidencePack {
  generatedAt: string;
  scope: string;
  disclosures: typeof ENTERPRISE_READINESS_DISCLOSURES;
  controls: EvidenceControlArea[];
  notImplemented: NotImplementedItem[];
  /** Exact string — readiness is NEVER represented as certification. */
  certifications: string;
  dataInventory: {
    entries: number;
    integrity: ReturnType<typeof verifyInventoryIntegrity>;
  };
  retentionPolicies: ReturnType<typeof getRetentionPolicyList>;
  accessReview?: AccessReviewResult;
  verification: {
    repoRoot: string;
    verifiedEvidenceFiles: number;
    /** Evidence paths that could not be verified — omitted with reason. */
    omitted: { path: string; reason: string }[];
  };
}

export interface EvidencePackOptions {
  /** Repo root for file verification (defaults to process.cwd()). */
  repoRoot?: string;
  /** Optional pre-computed access review to embed in the pack. */
  accessReview?: AccessReviewResult;
}

// ─── Control definitions ──────────────────────────────────────────────
// Every path below was verified to exist in this repository. At pack
// build time each path is re-verified; a missing file is omitted from
// `implemented` and surfaced in `verification.omitted`.

const CONTROL_AREAS: EvidenceControlArea[] = [
  {
    area: 'Security policies and vulnerability disclosure',
    implemented: [
      {
        what: 'Security policy and private vulnerability reporting process',
        evidence: ['SECURITY.md', 'docs/security/SECURITY-POLICY.md'],
      },
      {
        what: 'Secrets management guidance and environment reference',
        evidence: ['docs/security/SECRETS-MANAGEMENT.md', 'docs/ENV-SECRETS-REFERENCE.md'],
      },
      {
        what: 'Documented threat model',
        evidence: ['docs/security/THREAT-MODEL.md'],
      },
      {
        what: 'Point-in-time penetration test reports (no recurring-program commitment claimed)',
        evidence: ['docs/security/PENTEST-REPORT.md', 'docs/security/PENETRATION-TESTING-REPORT.md'],
      },
    ],
  },
  {
    area: 'Access control and least privilege',
    implemented: [
      {
        what: 'Role-based access control with role→permission matrix (7 roles, deny-by-default)',
        evidence: ['src/lib/rbac.ts'],
      },
      {
        what: 'Authenticated route middleware with permission checks and audited denials',
        evidence: ['src/lib/auth-middleware.ts'],
      },
      {
        what: 'MFA enforcement for sensitive admin operations (withPermissionAndMfa)',
        evidence: ['src/lib/auth-middleware.ts', 'src/app/api/auth/mfa/setup/route.ts'],
      },
      {
        what: 'Step-up confirmation tokens for sensitive actions (hashed, 5-minute expiry)',
        evidence: ['src/lib/security/require-confirmation.ts', 'src/app/api/admin/security/confirmation/request/route.ts'],
      },
      {
        what: 'Access review tooling (elevated roles, API key lifecycles, session ages, rule-based findings)',
        evidence: ['src/lib/security/access-review-service.ts', 'src/app/api/admin/security/access-review/route.ts'],
      },
    ],
  },
  {
    area: 'Audit logging and integrity',
    implemented: [
      {
        what: 'Tamper-evident hash-chained audit log (append-only writer, integrity verification)',
        evidence: ['src/lib/security/audit-chain.ts', 'src/app/api/admin/security/audit/verify-integrity/route.ts'],
      },
      {
        what: 'Admin audit access routes (bounded queries, security event filters)',
        evidence: ['src/app/api/admin/security/audit/route.ts', 'src/app/api/admin/security/config-changes/route.ts'],
      },
    ],
  },
  {
    area: 'Application security controls',
    implemented: [
      { what: 'Input validation utilities', evidence: ['src/lib/security/input-validator.ts'] },
      { what: 'Rate limiting with per-scope policies', evidence: ['src/lib/security/rate-limiter.ts', 'src/lib/security/rate-limit-policies.ts'] },
      { what: 'CSRF origin protection', evidence: ['src/lib/security/csrf-protection.ts'] },
      { what: 'Security headers', evidence: ['src/lib/security/security-headers.ts'] },
      { what: 'JWT issuance/verification hardening', evidence: ['src/lib/security/jwt-security.ts'] },
      { what: 'CORS allowlist configuration', evidence: ['src/lib/security/cors-config.ts'] },
      { what: 'URL guard (SSRF protection)', evidence: ['src/lib/security/url-guard.ts'] },
      { what: 'Outbound webhook signature verification', evidence: ['src/lib/security/webhook-security.ts'] },
      { what: 'Upload security controls', evidence: ['src/lib/security/upload-security.ts'] },
      { what: 'OAuth state validation', evidence: ['src/lib/security/oauth-state.ts'] },
    ],
  },
  {
    area: 'Encryption',
    implemented: [
      {
        what: 'Application-level AES-256-GCM encryption for user AI provider credentials',
        evidence: ['src/lib/crypto/encryption.ts', 'src/lib/ai/user-ai-provider-service.ts'],
      },
      {
        what: 'Encrypted Gmail OAuth token storage and Google Calendar token storage',
        evidence: ['src/lib/gmail-oauth-service.ts', 'src/lib/google-oauth.ts'],
      },
    ],
  },
  {
    area: 'Data lifecycle: inventory, retention, export, deletion',
    implemented: [
      {
        what: 'Machine-readable data inventory with runtime integrity verification against the Prisma schema',
        evidence: ['src/lib/security/data-inventory.ts', 'src/app/api/admin/security/data-inventory/route.ts'],
      },
      {
        what: 'Tested retention controls: dry-run default, bounded deletes, protected models (audit/billing never purged)',
        evidence: ['src/lib/security/retention-policy-service.ts', 'src/app/api/admin/security/retention/route.ts'],
      },
      {
        what: 'Pre-existing GDPR retention engine (anonymize/archive semantics, legal bases)',
        evidence: ['src/lib/compliance/retention.ts', 'src/app/api/gdpr/retention/route.ts'],
      },
      {
        what: 'User data export (GDPR portability, 24h rate limit)',
        evidence: ['src/app/api/gdpr/export/route.ts', 'src/app/api/settings/export/route.ts'],
      },
      {
        what: 'Account/data deletion (two-step GDPR deletion with PII anonymization; password-confirmed soft delete)',
        evidence: ['src/app/api/gdpr/delete/route.ts', 'src/app/api/settings/delete-account/route.ts'],
      },
    ],
  },
  {
    area: 'AI consent and provider disclosure',
    implemented: [
      {
        what: 'AI processing consent gate (fails closed without ai_processing consent)',
        evidence: ['src/lib/ai/consent-gate.ts', 'src/lib/ai/ai-provider.ts'],
      },
      {
        what: 'Consent state API with append-only history and audit logging',
        evidence: ['src/app/api/gdpr/consent/route.ts'],
      },
      {
        what: 'Gmail connect consent tracking (consentGiven/consentGivenAt on EmailAccount)',
        evidence: ['src/app/api/gdpr/consent/route.ts', 'prisma/schema.prisma'],
      },
    ],
  },
  {
    area: 'Credential lifecycle',
    implemented: [
      {
        what: 'API keys hashed at rest (SHA-256), prefix display, scopes, rate limits',
        evidence: ['src/lib/api-key-service.ts', 'prisma/schema.prisma'],
      },
      {
        what: 'API key revoke and rotate endpoints',
        evidence: ['src/app/api/settings/api-keys/[id]/revoke/route.ts', 'src/app/api/settings/api-keys/[id]/rotate/route.ts'],
      },
    ],
  },
  {
    area: 'Incident response and recovery',
    implemented: [
      {
        what: 'Incident response plan (severity levels, roles, escalation, timelines)',
        evidence: ['docs/security/INCIDENT-RESPONSE-PLAN.md'],
      },
      {
        what: 'Operational runbooks (CPU, memory, database, queue backlog)',
        evidence: ['docs/runbooks/README.md', 'docs/runbooks/database.md'],
      },
      {
        what: 'Backup and restore scripts with retention',
        evidence: ['scripts/backup/backup.sh', 'scripts/backup/restore.sh', 'scripts/backup/retention.sh'],
      },
      {
        what: 'Admin backup list/trigger API (super-admin only)',
        evidence: ['src/app/api/admin/backup/route.ts'],
      },
      {
        what: 'Disaster recovery documentation',
        evidence: ['docs/DISASTER_RECOVERY.md'],
      },
    ],
  },
  {
    area: 'Vulnerability, dependency and secret scanning',
    implemented: [
      {
        what: 'Secret-pattern scanner with mandatory redaction (pure library + tests)',
        evidence: ['src/lib/security/vulnerability-scan.ts'],
      },
      {
        what: 'Admin route running the secret scan on a bounded allowlist + dependency-audit summarizer',
        evidence: ['src/app/api/admin/security/vulnerability-scan/route.ts'],
      },
      {
        what: 'Repository-level scan runner (npm audit best-effort + secret scan)',
        evidence: ['scripts/security-scan.sh'],
      },
      {
        what: 'Pre-existing dependency/environment security scan script',
        evidence: ['scripts/security-scan.ts'],
      },
    ],
  },
  {
    area: 'Privacy, terms and legal',
    implemented: [
      { what: 'Privacy policy', evidence: ['docs/legal/PRIVACY-POLICY.md', 'docs/security/DATA-PRIVACY-POLICY.md'] },
      { what: 'Terms of service and acceptable use policy', evidence: ['docs/legal/TERMS-OF-SERVICE.md', 'docs/legal/ACCEPTABLE-USE-POLICY.md'] },
      { what: 'Cookie and refund policies', evidence: ['docs/legal/COOKIE-POLICY.md', 'docs/legal/REFUND-POLICY.md'] },
      { what: 'Per-user data processing agreement flow', evidence: ['src/app/api/gdpr/dpa/route.ts'] },
    ],
  },
];

const NOT_IMPLEMENTED: NotImplementedItem[] = [
  {
    what: 'SOC 2 / ISO 27001 / GDPR certification',
    honestReason:
      'No certification audit has been performed by any third-party auditor. This pack describes implemented controls (readiness) only and must never be cited as certification.',
  },
  {
    what: 'Full-disk / volume encryption',
    honestReason:
      'Encryption at rest outside the application-level credential columns depends on the deployment (cloud volume/database encryption). No full-disk encryption claim is made.',
  },
  {
    what: 'MFA TOTP secret application-level encryption',
    honestReason:
      '[STATUS: GAP] The schema comment for MfaConfig.secret says "Encrypted TOTP secret", but the MFA setup route currently stores the TOTP secret as-is; protection is database-level only. Backup codes are bcrypt-hashed.',
  },
  {
    what: 'Formal subprocessor registry with signed DPAs',
    honestReason:
      '[STATUS: GAP] Integrations are user-configured (AI providers, Gmail, Google Calendar, Telegram/WhatsApp) with per-connection consent, but no central subprocessor register or countersigned DPA set is maintained.',
  },
  {
    what: 'Scheduled/automated access reviews',
    honestReason:
      '[STATUS: GAP] Access-review tooling exists (this pack) but reviews are run manually on demand; no automated quarterly cadence is configured.',
  },
  {
    what: 'Recurring third-party penetration testing program',
    honestReason:
      'Point-in-time pentest reports exist (docs/security/PENTEST-REPORT.md); no recurring test program or external commitment is in place.',
  },
  {
    what: 'Encrypted backups (application-level)',
    honestReason:
      '[STATUS: GAP] Backup scripts compress (gz) but do not encrypt backup files; protection of the backup storage location is a deployment responsibility.',
  },
  {
    what: '24/7 security operations center / SIEM',
    honestReason:
      'Detection exists (security alerts, suspicious-activity detection, audit chain) but no 24/7 monitoring team or SIEM is operated.',
  },
];

// ─── Pack assembly ────────────────────────────────────────────────────

/**
 * Assemble the enterprise evidence pack. Every evidence path is verified
 * with fs.existsSync against the repo root; unverified paths are moved
 * to verification.omitted with an explicit reason (never silently kept).
 */
export function getEnterpriseEvidencePack(options: EvidencePackOptions = {}): EnterpriseEvidencePack {
  const repoRoot = options.repoRoot ?? process.cwd();
  const omitted: { path: string; reason: string }[] = [];
  let verifiedCount = 0;

  const controls: EvidenceControlArea[] = [];
  for (const area of CONTROL_AREAS) {
    const implemented: EvidenceControlItem[] = [];
    for (const item of area.implemented) {
      const verifiedEvidence: string[] = [];
      for (const evidencePath of item.evidence) {
        const absolute = path.join(repoRoot, evidencePath);
        if (fs.existsSync(absolute)) {
          verifiedEvidence.push(evidencePath);
          verifiedCount += 1;
        } else {
          omitted.push({
            path: evidencePath,
            reason: `File not found at pack build time (repoRoot=${repoRoot}) — control claim omitted rather than asserted without evidence.`,
          });
        }
      }
      // Keep the item only if at least one evidence file verified.
      if (verifiedEvidence.length > 0) {
        implemented.push({ what: item.what, evidence: verifiedEvidence });
      }
    }
    controls.push({ area: area.area, implemented });
  }

  const integrity = verifyInventoryIntegrity();

  return {
    generatedAt: new Date().toISOString(),
    scope:
      'Security, privacy and enterprise-trust readiness evidence for AcquisitionOS (single Next.js modular monolith). Covers: security policies, data inventory/classification, privacy disclosures, terms, AI consent, provider disclosures, retention, user export/deletion, credential lifecycle, audit retention/integrity, least-privilege access reviews, incident response, vulnerability/dependency/secret scanning, encryption posture, backup/recovery and legal documents. Readiness only — not certification.',
    disclosures: ENTERPRISE_READINESS_DISCLOSURES,
    controls,
    notImplemented: NOT_IMPLEMENTED,
    certifications: CERTIFICATIONS_STATEMENT,
    dataInventory: { entries: DATA_INVENTORY.length, integrity },
    retentionPolicies: getRetentionPolicyList(),
    accessReview: options.accessReview,
    verification: {
      repoRoot,
      verifiedEvidenceFiles: verifiedCount,
      omitted,
    },
  };
}
