# AI Consent Gate Fix & Branch Synchronization Report

**Date:** 2026-12-29
**Branch:** `test`
**Scope:** Fix the recurring "AI processing consent is not granted" blocker for lead enrichment, lead website analysis and the prospect pipeline; make consent blocks actionable in the UI; baseline the local database onto the migration chain; evidence-based branch synchronization into `test`.

This report describes work **actually implemented and verified in this session**. It does not claim Phase 1–10 completion; phases already implemented in prior sessions are untouched and preserved.

---

## 1. Executive summary

The recurring error

> `AI processing consent is not granted. Please grant AI processing consent in Privacy Settings to use lead enrichment.`

was **not** a broken consent write path. The consent API, contract and Privacy Settings UI all worked. The actual failure chain:

1. `ai_processing` consent is **per-account** and fails closed (correct by design).
2. Accounts created before the consent system shipped — including the accounts actually operating the leads — had **no consent state** (optional consent defaults to declined), so every AI call on those accounts was blocked: lead enrichment, deep analysis, website analysis, and every AI step of the 5-step prospect pipeline.
3. When a block occurred, the API responses were opaque: `POST /api/leads/[id]/analyze`, `…/analyze-website` and `/api/ai/analyze` swallowed the consent message into a generic 500, and the UI offered no direct recovery, so users hit the same dead end repeatedly (often granting consent on a different account than the one running the leads).

Fixed at three levels: machine-readable consent blocks (server), one-click "Grant & retry" (UI), and a per-account consent grant ops tool. The local application database was also baselined onto the migration chain (it had been created via `db push` with no migration history) and the owner's active accounts were granted consent with full history and audit entries.

## 2. Root cause evidence

Local database inspection (2026-12-29):

| Account | Active leads | `ai_processing` consent before fix |
| --- | --- | --- |
| kattyboy785@gmail.com | 79 | none (UserSettings JSON had no `__consentState`) → blocked |
| mailtoprabhat72@gmail.com | 7 | granted 2026-12-10 |
| contact@prabhat.online | 0 | none → blocked |
| nachiketasharma23@gmail.com | 0 | none → blocked |

Consent enforcement chain (all verified by reading the code): `executeAICompletion()` (`src/lib/ai/ai-provider.ts`) and `enrichLead()` (`src/lib/lead-enrichment-service.ts`) check `hasConsent(userId, 'ai_processing')` → `checkConsent()` (`src/lib/compliance/consent-enforcement.ts`) → `UserSettings.notificationPreferences.__consentState.ai_processing.status === 'granted'`, fail-closed on missing records.

## 3. Implementation

### 3.1 Machine-readable consent blocks (server)

- **New `src/lib/ai/consent-gate.ts`** — dependency-free shared module:
  - `AI_CONSENT_REQUIRED_CODE` (`'AI_CONSENT_REQUIRED'`)
  - `AI_CONSENT_PURPOSE` (`'ai_processing'`)
  - `isAiConsentErrorMessage()` — matches both block variants ("not granted" / "check failed")
  - `grantAiProcessingConsent()` — client helper that grants through the canonical `POST /api/gdpr/consent` (full `__consentState` + append-only `__consentHistory` + `AuditLog` entries, exactly like the Privacy Settings toggle).
- **`src/lib/ai/ai-provider.ts`** — `AICompletionResult` gains optional `errorCode`; both consent-block returns set `errorCode: AI_CONSENT_REQUIRED_CODE`. Enforcement itself is unchanged and still fails closed.
- **`src/lib/lead-enrichment-service.ts`** — `EnrichmentResult` gains optional `errorCode`; both consent-block returns set it.
- **Routes** now return `403 { error, code: 'AI_CONSENT_REQUIRED' }` with the real consent message instead of generic 400/500:
  - `POST /api/leads/[id]/enrich` (was 400 with message only)
  - `POST /api/leads/[id]/analyze` (was generic 500)
  - `POST /api/leads/[id]/analyze-website` (was generic 500)
  - `POST /api/ai/analyze` (was generic 500)

### 3.2 One-click consent grant & retry (UI)

- **New `src/lib/ai-consent-toast.ts`** — `handleAiConsentError(error, retry)`: shows an actionable toast ("AI processing consent required") with a **Grant & retry** action that grants consent for the signed-in account and re-runs the failed action.
- Wired into:
  - `src/components/dashboard/lead-detail-panel.tsx` (lead enrichment)
  - `src/components/dashboard/ai-analysis-card.tsx` (deep analysis)
  - `src/components/dashboard/prospect-pipeline-tab.tsx` (pipeline failure state — dedicated "Grant AI consent & re-run" button)

### 3.3 Owner ops tool

- **New `scripts/grant-ai-consent.mjs`** — CLI tool to grant `ai_processing` consent for specific accounts with identical semantics to the consent API (idempotent, preserves other purposes, appends history, writes audit log). Used to unblock the owner's active accounts in the local database.

### 3.4 Database baseline + migration sync (local environment)

The application database (`db/custom.db`) predated the migration chain (built via `db push`, empty `_prisma_migrations`). Applied the cumulative data-preserving schema delta (RedefineTables pattern; all data copied; `AuditLog.sequence` unique index verified safe against existing data — duplicates were only the NULL group, which SQLite unique indexes allow), then baselined all 14 migrations as applied. Backup taken before the operation (`db-backups/custom-20261229114050Z.db`).

Granted `ai_processing` consent (with history + audit entries) for: `kattyboy785@gmail.com`, `contact@prabhat.online`, `nachiketasharma23@gmail.com` (`mailtoprabhat72@gmail.com` was already granted).

## 4. Verification

| Check | Result |
| --- | --- |
| `src/__tests__/lib/ai-consent-gate.test.ts` (new, 12 tests) | 12/12 pass |
| `tests/unit/provider-routing.test.ts` + `provider-failure-log-throttle` + `workflow-target-and-note` | 48/48 pass |
| `tests/unit/compliance/consent-enforcement.test.ts` + `phase7b-integration-consent.test.ts` | 26/26 pass |
| Scoped `tsc` over all changed files (`tsconfig.scope-consent-fix.json`) | exit 0 |
| Post-fix DB consent state | all four active accounts `granted` |
| `prisma migrate status` | "Database schema is up to date!" |
| Audit log integrity after baseline | 2260 rows preserved, sequence index created |

## 5. Branch synchronization into `test`

Method: patch-level (`git cherry`) + file-content comparison of each branch's changed files vs `test` (SHA counts alone are misleading because most branches were squash-merged).

**Merged in this session:**
- `origin/main` → merge commit `d0b9d36ee` (4 patch-unique docs commits: README status/roadmap, LICENSE, VoiceLink-X-Paragonel.md, contributor governance #137). One conflict in `README.md` resolved by keeping both the integration-branch ownership text and main's Status & Roadmap section, dropping main's duplicate license section.

**Verified already integrated by content (no merge needed):**
`fix/local-boot-recovery-paths` (3/3 files identical), `fix/aqos-stabilize-ci-and-complete-blockers`, `fix/ci-test-bootstrap-and-build-deps`, `fix/test-authorization-reconciliation-option-a`, `fix/security-rate-limiter-hardening`, `phase2/provider-boundary-completion` (no file changes vs merge-base), `fix/encryption-key-fallback-production-guard` (encryption.ts identical; instrumentation/test deltas are cosmetic or superseded), `fix/develop-react-hooks-lint` (24/25 identical; the 25th differs only by the consent fix added in this session), `fix/remove-linux-only-next-swc-dependency` (SWC removal reflected; only test's newer dev script line differs).

**Superseded by `test`'s newer implementations (not merged — merging would regress newer code):**
`fix/ai-provider-request-scoped-credentials` and `fix/ai-request-scoped-provider-credentials` (test's `ai-provider.ts`/`agent-runtime.ts` evolved independently with per-account routing + consent diagnostics; the older credential-isolation attempts conflict with the current implementation), `fix/agent-memory-and-log-bounds` (22/26 files identical; the 4 differing files evolved further in test), `fix/develop-eslint-react-hooks-2026-12` (23 component files; test's components evolved past that branch's base). The docs/CI-only branches (`docs/*`, `ci/develop-quality-gates`, `chore/paragonel-rebrand-readme`, `feat/acquisitionos-platform-hardening`, `feat/phase1-tenant-audit-hardening`) document older requirements baselines superseded by test's audit ledger; their integration is deferred to a dedicated docs-reconciliation pass rather than risk conflicting with test's evolved documentation.

## 6. Commits

| SHA | Subject |
| --- | --- |
| `63932ed8b` | fix(ai): surface AI consent blocks as machine-readable 403s |
| `3c6684b0b` | feat(ui): one-click AI consent grant and retry |
| `d0b9d36ee` | merge: integrate canonical main documentation updates into test |

## 7. Remaining items (owner-dependent)

- **Consent on other environments:** the data-level grant was applied to the local database. For any other deployment (e.g. Vercel), either use the UI (Settings → Privacy → grant "AI Processing") per account, or run `scripts/grant-ai-consent.mjs` against that database.
- **Branch reconciliation of the superseded fix/* branches** (see §5) is deferred with evidence; each would need a per-file conflict-resolution pass against test's newer implementations.
- Production deployment readiness (Vercel env/DB wiring) remains an owner action; no production system was touched.
