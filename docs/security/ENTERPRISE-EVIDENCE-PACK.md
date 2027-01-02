# AcquisitionOS — Enterprise Evidence Pack (NEW-12)

> **Generated**: 2026-12-30 (package NEW-12, issue #218 / EXP-12) | **Maintained by**: platform team
> **Machine-readable version**: `GET /api/admin/security/evidence` (RBAC: `audit.read`, MFA enforced) and
> `src/lib/security/enterprise-evidence.ts` (assembler with per-file existence verification).

---

> **NOT A CERTIFICATION: AcquisitionOS has NOT obtained SOC 2, ISO 27001, or GDPR certification,
> and no third-party auditor has issued any security certification for this product. This evidence
> pack describes implemented technical and organizational controls only ("readiness"), which is
> distinct from certification. Do not represent AcquisitionOS as SOC 2, ISO 27001, or GDPR certified.**

Certification status string used by the API (`GET /api/admin/security/evidence` → `certifications`):

> `NONE — this product has no SOC 2 / ISO 27001 / GDPR certification; this pack describes implemented controls only`

Every claim below maps to a file in this repository that exists at the time of writing; the API
assembler re-verifies file existence on every call and omits unverifiable claims with an explicit
reason. Gaps are marked **[STATUS: GAP]** — they are evidence too.

---

## 1. Scope

Security, privacy and enterprise-trust readiness for the AcquisitionOS single Next.js modular
monolith: security policies; data inventory/classification; privacy disclosures; terms; AI consent;
provider disclosures; retention; user export/deletion; account and credential deletion; audit
retention/access; least-privilege internal access; incident response; vulnerability management;
dependency/secret scanning; encryption in transit/at rest; backup security; access reviews;
compliance evidence; vendor/subprocessor documentation.

## 2. Security policies (existing documents — all present in-repo)

| Document | Path |
|---|---|
| Vulnerability reporting & coordinated disclosure | `SECURITY.md` |
| Security policy | `docs/security/SECURITY-POLICY.md` |
| Secrets management | `docs/security/SECRETS-MANAGEMENT.md`, `docs/ENV-SECRETS-REFERENCE.md` |
| Threat model | `docs/security/THREAT-MODEL.md` |
| Incident response plan | `docs/security/INCIDENT-RESPONSE-PLAN.md` |
| OWASP compliance mapping | `docs/security/OWASP-COMPLIANCE.md` |
| Point-in-time pentest reports | `docs/security/PENTEST-REPORT.md`, `docs/security/PENETRATION-TESTING-REPORT.md` |

## 3. Data inventory and classification

Machine-readable inventory: `src/lib/security/data-inventory.ts` (29 entries), served at
`GET /api/admin/security/data-inventory` with a runtime integrity check that verifies every
entry's model and field names against the generated Prisma client (`Prisma.dmmf`). An entry
naming a model that does not exist fails integrity — the inventory cannot drift into fiction.

Classification scheme: fields are `pii_direct` / `pii_derived` / `sensitive` / `internal` / `public`;
entries carry categories (`pii`, `financial`, `credentials`, `telemetry`, `content`, `system`),
purpose, retention policy + controller, encryption-at-rest posture, and honest
deletion/export paths.

Summary (see the API for full entries):

| Model | Categories | Notable classified fields |
|---|---|---|
| `User` | pii, credentials | email/name/phone (pii_direct), passwordHash, resetOtp/loginOtp/magicLinkToken (sensitive) |
| `UserSession` | credentials, telemetry | refreshToken (sensitive), ipAddress/userAgent (pii_derived) |
| `MfaConfig` | credentials | secret (sensitive — **[STATUS: GAP]** see §12), backupCodes (hashed, sensitive) |
| `EmailAccount` | credentials, pii | accessToken/refreshToken (sensitive, AES-256-GCM encrypted) |
| `GoogleCalendarToken` | credentials | accessToken/refreshToken (sensitive, encrypted) |
| `UserAIProvider` | credentials | encryptedCredential (AES-256-GCM, sensitive) |
| `ApiKey` | credentials | keyHash (SHA-256, sensitive), keyPrefix (internal, display-safe) |
| `Lead` | pii, content | ownerName/email/phone/whatsapp/linkedin (pii_direct) |
| `Communication` | content, pii | content (pii_direct), AI-provenance flag |
| `Meeting` / `MeetingIntelligence` | content, pii | attendees/notes/facts (pii_direct) |
| `EmailVerification` | telemetry | email (pii_direct) — cache keyed by prospect email |
| `EmailSuppression` | pii | email (pii_direct) — deliberately retained (compliance suppression) |
| `SocialDraft` | content | content (pii_direct) — DRAFT-ONLY by design (no publishing) |
| `Subscription` / `PaymentOrder` / `CreditsLedger` | financial | provider references (sensitive), gstNumber (pii_direct) — legal hold |
| `AuditLog` | system, telemetry | hash-chain fields; ipAddress/userAgent (pii_derived) — protected |
| `GdprRequest` / `DataExport` | system | request ledger — retained as compliance evidence |
| `SecurityAlert` / `KnownDevice` / `LoginHistory` / `ApiKeyUsage` / `AiUsageEvent` | telemetry | ip/device-derived signals (pii_derived) |

Honest gaps in the inventory itself (documented per entry): several content models
(`Meeting`, `SocialDraft`, `MeetingIntelligence`, `EmailSuppression`, `KnownDevice`) are **not**
included in `GET /api/gdpr/export`, and some have **no automated deletion path**
([STATUS: GAP]).

## 4. Privacy disclosures and terms (existing documents)

| Document | Path |
|---|---|
| Privacy policy | `docs/legal/PRIVACY-POLICY.md`, `docs/security/DATA-PRIVACY-POLICY.md` |
| Terms of service | `docs/legal/TERMS-OF-SERVICE.md` |
| Acceptable use | `docs/legal/ACCEPTABLE-USE-POLICY.md` |
| Cookie policy | `docs/legal/COOKIE-POLICY.md` |
| Refund policy | `docs/legal/REFUND-POLICY.md` |
| Per-user DPA acceptance flow | `GET/POST /api/gdpr/dpa` (`src/app/api/gdpr/dpa/route.ts`) |

No separate public-facing privacy portal exists — policies live in-repo and are served by the
application docs. **[STATUS: GAP]** No cookie-consent banner for analytics cookies is claimed here.

## 5. AI consent

- AI processing is consent-gated and **fails closed**: `src/lib/ai/ai-provider.ts`
  (`executeAICompletion`) and `src/lib/lead-enrichment-service.ts` (`enrichLead`) block AI calls
  without the `ai_processing` consent purpose.
- Machine-readable consent contract: `src/lib/ai/consent-gate.ts`
  (`AI_CONSENT_REQUIRED_CODE`, `AI_CONSENT_PURPOSE`).
- Consent state + append-only history are stored in `UserSettings` and exposed via
  `GET/POST /api/gdpr/consent`; every change is written to the tamper-evident audit chain.
- Gmail connect requires explicit consent (`EmailAccount.consentGiven` / `consentGivenAt`).
- Social features are draft-only by design — no automated publishing to any social platform.

## 6. Provider disclosures (vendors/subprocessors)

All third-party processing goes through **user-configured integrations** (no hard-wired
subprocessors): AI providers (`openai | anthropic | gemini | deepseek | openrouter | z-ai` per
`UserAIProvider`), Gmail (Google OAuth), Google Calendar, and optional Telegram/WhatsApp
notification channels. Provider credentials are AES-256-GCM encrypted
(`src/lib/crypto/encryption.ts`) and only decrypted in-process for outbound calls.

**[STATUS: GAP]** No central subprocessor register with countersigned DPAs is maintained; the
per-user DPA flow (`/api/gdpr/dpa`) is the only DPA artifact. Vendor security questionnaires are
not on file.

## 7. Retention, export and deletion

**Retention catalog (NEW-12, tested)** — `src/lib/security/retention-policy-service.ts`, served at
`GET /api/admin/security/retention`:

| Category | Days | Protected? |
|---|---|---|
| `audit_logs` | 365 | YES — never purged (hash chain + legal hold) |
| `billing_records` | 2555 (~7y) | YES — never purged (tax/financial hold) |
| `telemetry_events` | 90 | purgeable (bounded) |
| `communications_content` | 730 | purgeable (bounded) |
| `meeting_intelligence_facts` | 730 | purgeable (bounded) |
| `email_verification_cache` | 90 (cutoff on `checkedAt`) | purgeable (bounded) |
| `ai_chat_content` | 180 | purgeable (bounded) |

Hard rules enforced by code and tests: `dryRun` defaults to **true** (never deletes); execution is
bounded to 1000 rows/model/call; `AuditLog`, `CreditsLedger`, `PaymentOrder`, `PaymentWebhook`,
`Invoice`, `Subscription` (plus `Coupon`, `TaxRate`, `CreditAddon`) are **never** purgeable —
requesting `audit_logs` or `billing_records` returns an honest validation error; the purge action
itself is recorded in the tamper-evident audit chain. Execution requires the super-admin-only
`rbac.assign` permission with MFA (`POST /api/admin/security/retention`).

**Pre-existing GDPR retention engine** (anonymize/archive semantics, legal bases, GDPR articles):
`src/lib/compliance/retention.ts` via `GET /api/gdpr/retention` — this pack references it rather
than replacing it.

**Export (data-subject rights):** `GET /api/gdpr/export` (full JSON export, 24h rate limit,
30-day link expiry; secrets and credential material excluded) and `POST /api/settings/export`.

**Deletion (account/credential):**
- `POST /api/gdpr/delete` — two-step (request → confirm within 24h), PII anonymization, sessions/
  MFA/API keys/email accounts/chat history deleted, financial records **retained** under legal
  hold with anonymized ownership.
- `POST /api/settings/delete-account` — password-confirmed soft delete.
- `POST /api/settings/api-keys/[id]/revoke` and `/rotate` — credential revocation/rotation.
- `POST /api/auth/signout` + `GET /api/settings/sessions` — session revocation/management.

## 8. Audit logging, retention and access

- Tamper-evident hash chain: `src/lib/security/audit-chain.ts` (append-only writer, per-event
  hashes, sequence chain, secret redaction before write).
- Integrity verification API: `GET /api/admin/security/audit/verify-integrity`.
- Admin audit access: `GET /api/admin/security/audit` (+ `/[id]`, `/config-changes`,
  `/role-changes`, `/events`, `/suspicious-activity`, `/confirmation`), all behind
  `withPermissionAndMfa`.
- Audit retention: **protected** — never purged by automated retention (see §7); no update/delete
  code path exists for audit rows. Honest limitation (documented in `audit-chain.ts`): a hash chain
  stored only in the same database cannot prove its final rows were deleted — terminal-deletion
  detection would require an external append-only checkpoint.

## 9. Least-privilege internal access

- RBAC: `src/lib/rbac.ts` — 7 roles (super_admin, owner, admin, member, viewer, support,
  analytics), explicit role→permission matrix, deny-by-default, self-escalation prevented.
- MFA enforcement on sensitive admin operations: `withPermissionAndMfa` (`src/lib/auth-middleware.ts`).
- Step-up confirmation for sensitive actions: `src/lib/security/require-confirmation.ts`
  (hashed 5-minute tokens, `SensitiveActionConfirmation` model).
- Access review tooling (NEW-12): `GET /api/admin/security/access-review`
  (`src/lib/security/access-review-service.ts`) — lists elevated accounts from `User.role` and
  `OrgMember.role`, API key lifecycles (never-expiring keys flagged **high**), session ages,
  MFA coverage for super_admins, and rule-based findings with recommendations. All signals are
  read from live data; an empty database yields an empty review, never fabricated findings.
- **[STATUS: GAP]** Reviews are run on demand; no scheduled automated review cadence exists.

## 10. Incident response

- Plan: `docs/security/INCIDENT-RESPONSE-PLAN.md` (SEV-1..SEV-4 severity levels, roles, escalation,
  response times, post-mortem template).
- Operational runbooks: `docs/runbooks/` (CPU, memory, database, queue backlog).
- Disaster recovery: `docs/DISASTER_RECOVERY.md`; incident history example:
  `docs/incidents/INC-DB-ISOLATION-001-*.md`.
- Vulnerability reporting: `SECURITY.md` (private reporting, coordinated disclosure, no fixed SLA promised).
- **[STATUS: GAP]** No 24/7 SOC, SIEM, or external incident-response retainer is claimed.

## 11. Vulnerability, dependency and secret scanning (NEW-12 tooling)

- Secret-pattern scanner (pure, redaction mandatory): `src/lib/security/vulnerability-scan.ts` —
  AWS access keys, GitHub tokens, Google API keys, Stripe live keys, JWTs, PEM private-key
  headers, generic `api_key=`/`password=` assignments, bearer tokens. Findings NEVER echo the full
  secret.
- Admin route (bounded allowlist `src/`, `scripts/`, `prisma/`, 20MB cap, redacted output):
  `POST /api/admin/security/vulnerability-scan` (RBAC: `security.events.read`, MFA enforced);
  also summarizes provided `npm audit --json` output (the library never runs npm audit).
- Repo-level runner: `bash scripts/security-scan.sh` (npm audit best-effort + secret scan via
  `node --experimental-strip-types`, Node >= 22).
- Pre-existing scanner (env/dependency checks): `scripts/security-scan.ts` (`npm run security:scan`).
- Dependency posture at pack generation (honest snapshot from the runner): 62 vulnerabilities —
  4 critical, 39 high, 17 moderate, 2 low.
- **Remediation 2026-12-31 (NEW-12, pushed to `test`):** safe-semver fixes applied first
  (`npm audit fix`), then `nodemailer` 8.0.7→11.4.1 (4 HIGH advisories fixed, send-transport API
  unchanged, notification + SMTP-adapter tests green) and `sharp` 0.34.x→0.35.6 (libvips/
  libheif/librsvg advisories fixed, avatar-resize usage unchanged). Two unused dependencies with
  advisory chains (`@mdxeditor/editor`, `react-syntax-highlighter` — zero references in
  `src/`, `tests/`, `scripts/`) were removed outright. Post-remediation posture: **14
  vulnerabilities — 0 critical, 10 high, 4 moderate, 0 low.** The remaining 14 have NO fixed
  upstream release available (npm marks the entire modern release range of `cheerio` and
  `exceljs` as affected); they are handled by compensating controls below, not by pretending
  they are fixed. No vulnerability was suppressed or ignored to produce these numbers.
- Scan findings at pack generation (honest snapshot): redacted findings include committed
  JWT-looking tokens in `scripts/.repro-cookies*.txt` and `scripts/.t-*.txt` (HIGH — rotate/revoke
  those sessions and remove the files), plus medium/low heuristic matches (mostly documentation
  templates and variable assignments). No secret material is reproduced in this document.
- **Remediation 2026-12-31 (NEW-12):** all ten committed credential/PII artifacts were removed
  from git tracking (`scripts/.repro-cookies*.txt`, `scripts/.t-*.txt`, `scripts/qa-*.cookies`,
  `scripts/phase3-token.txt`, `scripts/.repro-leads.json`), `.gitignore` hardened, and the
  API-docs example bearer token replaced with an explicit placeholder. Rotation of the signing
  secrets and session revocation are recorded as required owner actions in
  `docs/security/SECRETS-MANAGEMENT.md` §5 — commit history still contains the files and shared
  history must not be rewritten without owner authorization, so rotation is mandatory, not
  optional.
- **Compensating control for the unfixable cheerio-chain advisories (2026-12-31):** because the
  app parses UNTRUSTED HTML (fetched third-party websites) and no fixed cheerio release exists,
  `src/lib/security/html-parse-guard.ts` now caps element-nesting depth at 128 BEFORE cheerio
  parses anything (linear scan, early-exit). All five untrusted-HTML call sites
  (discovery-engine, website-scorer, source-adapters x2, prospecting website-fetch) route
  through `safeCheerioLoad` and refuse adversarially deep documents honestly instead of
  crashing. The `exceljs`-chain advisories (unzipper Zip Slip / uuid) affect the xlsx READ
  path; AcquisitionOS only WRITES xlsx (exports) — no user-uploaded xlsx is ever read — so the
  vulnerable code path is not reachable in current usage. Both remain open advisories in the
  dependency posture above; they are documented risks, not claimed fixes.

## 12. Encryption

**In transit**: TLS is terminated at the deployment perimeter (platform/reverse proxy). The
application does not terminate TLS itself; it enforces complementary controls (secure cookies,
CSRF origin checks — `src/lib/security/csrf-protection.ts`, security headers —
`src/lib/security/security-headers.ts`, CORS allowlists — `src/lib/security/cors-config.ts`).
No claim is made about specific TLS versions or cipher suites — deployment-level properties.

**At rest**: application-level **AES-256-GCM** for credential columns only
(`src/lib/crypto/encryption.ts`): `UserAIProvider.encryptedCredential`, Gmail OAuth tokens
(`EmailAccount`), Google Calendar tokens. API keys are stored as SHA-256 hashes
(`ApiKey.keyHash`); passwords are bcrypt-hashed; MFA backup codes are bcrypt-hashed.
Everything else is protected at the **database level per deployment** (cloud volume/database
encryption where the deployment provides it). **No full-disk encryption claim is made.**
**[STATUS: GAP]** MFA TOTP secrets (`MfaConfig.secret`) are stored database-level only — the
setup route does not apply application-level encryption (schema comment is aspirational).

## 13. Backup security

- Scripts: `scripts/backup/backup.sh`, `restore.sh`, `retention.sh`, `snapshot.sh`
  (`npm run backup` / `backup:restore`), DB-safety guards (`scripts/db-safety.mjs`).
- Admin API: `GET/POST /api/admin/backup` (super-admin only, MFA required).
- Disaster recovery documentation: `docs/DISASTER_RECOVERY.md`.
- **[STATUS: GAP]** Backups are compressed (gz) but not encrypted by the application;
  protection of the backup location is a deployment responsibility.

## 14. Compliance evidence summary

Readiness only — **not certification**. Controls described in this pack are implemented and
verifiable by file; certification audits (SOC 2 Type I/II, ISO 27001, GDPR accountability
documentation) have not been performed. Assembled machine-readable pack:
`GET /api/admin/security/evidence` (each evidence file is re-verified with `fs.existsSync` at
build time; unverifiable claims are omitted with reasons in `verification.omitted`).

## 15. Known open items (honest register)

1. **[STATUS: GAP]** No SOC 2 / ISO 27001 / GDPR certification (readiness only).
2. **[STATUS: GAP]** MFA TOTP secret not application-level encrypted (§12).
3. **[STATUS: GAP]** No central subprocessor registry / countersigned DPA set (§6).
4. **[STATUS: GAP]** No scheduled automated access reviews (§9).
5. **[STATUS: GAP]** No recurring penetration-test program (point-in-time reports only) (§2).
6. **[STATUS: GAP]** Backups not application-level encrypted (§13).
7. **[STATUS: GAP]** No 24/7 SOC/SIEM (§10).
8. **Mitigated finding**: committed session JWTs in `scripts/.repro-cookies*.txt`,
   `scripts/.t-*.txt`, `scripts/qa-*.cookies`, `scripts/phase3-token.txt` and lead PII in
   `scripts/.repro-leads.json` (§11) — files removed from tracking; **rotation of
   `JWT_SECRET`/`JWT_REFRESH_SECRET` + session revocation remains a required owner action**
   (history still contains the files; see `docs/security/SECRETS-MANAGEMENT.md` §5).
9. **Reduced, not cleared**: dependency audit — 62 → 14 vulnerabilities after upgrades and
   removal of two unused packages (§11); the remaining 14 (cheerio/exceljs chains, dev-tooling
   glob/minimatch) have no fixed upstream release and carry documented compensating controls.
   This is an improved, honestly-reported posture, not a clean one.
