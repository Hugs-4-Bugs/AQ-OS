## Database recovery + Phase 1 owner-transfer + Phase 2 credential control plane — 2027-01-01 (fifth session)

Owner-directed implementation on `test` (base `05903687b`), delivered on the feature branch `feature/acquisitionos-complete-implementation`:

- **Existing-database recovery (mandate §7):** the application database `db/custom.db` (115 tables, 43 users, 536 leads, no `_prisma_migrations` — pure `db push` drift) was reconciled to the chain end-state ATOMICALLY and ADDITIVELY: 27/27 migrations applied in one transaction via `scripts/reconcile_existing_db.py` (pre-pass for missing columns; per-statement tolerance ONLY for already-exists/duplicate-column; row-count + integrity verification; zero row loss; 176 tables). Two pre-existing backups kept outside the repo; verified on a trial copy first. Root-caused a SQLite 3.55 trap (CREATE UNIQUE INDEX on a missing column raises a misleading IntegrityError) and fixed it via the pre-pass. Residual schema-vs-datamodel diff equals the canonical fresh-deploy drift class (partial unique indexes, index-name casing) — the reconciled DB is at least as complete as a fresh `migrate deploy` (evidence: `.recovery-evidence/recon-diff.txt` vs `fresh-diff.txt`).
- **Phase 1 (#150) — ownership transfer + last-owner protection:** `transferWorkspaceOwnership` service (`src/lib/workspace-ownership-transfer-service.ts`) + `POST /api/team/transfer-ownership` — the ONLY sanctioned owner-change path; only the active owner may transfer; conditional single-winner demote/promote + `Organization.ownerId` swap + HIGH-severity audit event ALL in one transaction (fail-closed: audit failure rolls back the transfer). New partial unique index `OrgMember_single_active_owner_key` (migration `20270101120000`) enforces at most ONE active owner per workspace at the database level (pre-flight verified: zero multi-owner orgs on the live DB). 7 integration tests on real SQLite (happy path, admin/member rejection, self/inactive/foreign-target rejection, audit-failure rollback, DB-level invariant, chain transfer + immutable-owner regression).
- **Phase 2 (#151) — workspace credential + budget control plane:** new models `WorkspaceProviderCredential` + `ProviderBudgetConfig` (additive migration `20270101130000`); central resolver `src/lib/integrations/provider-credentials.ts` (workspace BYOK → platform env → none; invalid workspace credential FAILS CLOSED); pre-call guard `assertProviderCallAllowed` (enablement kill-switch + monthly ceiling counted from ProviderUsageEvent); audited lifecycle (save/rotate/delete with masked hints only). Wired: MillionVerifier single-verify + bulk routes + bulk lib (apiKeyOverride), Apollo people-search/enrichment/validation (apiKeyOverride), Hunter/Companies House key paths governed through the resolver.
- **Provider & Integration Configuration Center (mandate §8):** full-stack `provider-config-tab` (dashboard tab "Provider Config") — per-provider card (category, masked hint, last test result/time, enable switch, monthly limit, current-month usage), save/rotate credential, real Test-connection (Apollo credit-free profile check; Companies House Public Data API; honest format-check for Hunter/MillionVerifier with explicit no-credit-spend statement), free/no-key sources (GLEIF/SEC EDGAR/Wikidata/OSM) shown as always-available instead of demanding keys. Server-side RBAC (owner/admin) on every route; secrets never returned.
- **Verification:** 13 new integration tests green (7 ownership-transfer + 6 credential-plane); scoped tsc 0 errors over the full changed-file import graph; ESLint 0 on all changed files; regression suites green (auth/email 111, discovery+eligibility 86, workspace/invitation 6-suite set); fresh-DB `migrate deploy` 29/29.
- **Phase position unchanged:** Phase 1 #150 IN PROGRESS — NOT ACCEPTED (remaining: full 594-route classification is a workload, two-account browser acceptance, live payment webhooks per owner-credential availability); Phase 2 #151 IN PROGRESS (managed-credential plan mapping still unspecified — owner decision); Phases 3–10 NOT STARTED. No phase transition, issue closure, merge or release is claimed. Live provider verification still requires owner credentials (APOLLO/MILLIONVERIFIER/HUNTER/COMPANIES_HOUSE keys, Gmail SMTP app password).

## NEW-02 email verification/suppression + NEW-03 social draft library — 2026-12-30

- **NEW-02 (milestone #32; parent #208; children #223-#227) — implemented core:** `src/lib/email/verification-service.ts` (RFC-lite syntax validation; bounded 5s MX/DNS check classifying no-MX as invalid vs DNS-outage as honest `unknown`; configurable provider adapter — MillionVerifier implemented per the roadmap, enabled only with `EMAIL_VERIFICATION_PROVIDER` + `MILLIONVERIFIER_API_KEY`, never called implicitly; safe provider failure → recorded `provider_error`/`unknown`, never a crash; persistence with source/provider/confidence/freshness; cache hits served with `source='cache'`; local-only checks NEVER claim `valid` — status stays honest `unknown`) and `src/lib/email/pre-send-eligibility.ts` (the server-side pre-send gate: syntax, verification [invalid blocks; risky/catch_all/unknown surface as warnings — the verified-only policy is an owner decision], unified suppression [personal + workspace scope], legacy unsubscribe + hard-bounce blocking, duplicate-recipient capability). Wired into `sequence-execution-engine.canSendToLead` (defense in depth; duplicate check skipped — sequences own their cadence) and `autonomous-outreach.dispatchOutreach` (fail-closed blocks with actionable reasons). **Contract preservation:** the dispatch route's DOCUMENTED at-least-once no-automatic-dedup contract ("2 calls → 2 rows", `tests/e2e/idempotency-retry-duplication.test.ts`) is preserved — duplicate-recipient prevention is implemented and unit-tested as a capability but NOT enabled on the dispatch path pending an explicit owner decision. Additive migration `20261230130000_email_verification_foundation` (EmailVerification + EmailSuppression; partial unique indexes close SQLite's NULL-distinct gap; apply/constraints/rollback verified 22 assertions via python-sqlite3 replica per the repo's migration-verification convention). Tests: `tests/unit/email-verification.test.ts` (26) + `tests/unit/pre-send-eligibility.test.ts` (17) — syntax, MX taxonomy, adapter classification/failure, cache/freshness/force, tenant scoping, suppression taxonomy, duplicate window + skip flag. NOT implemented (honest): SPF/DKIM/DMARC visibility, sender-domain verification, warmup (no provider contract authorized), complaint ingestion beyond the suppression reason taxonomy, delivery feedback dashboards.
- **NEW-03 (milestone #37; parent #209; children #228-#230) — implemented:** `src/lib/social/social-draft-service.ts` + `/api/social/drafts` routes + `SocialDraftsTab` UI (dashboard tab "Social Drafts"). DRAFT-ONLY BY DESIGN and disclosed in the UI: there is no publishing code path (LinkedIn/Instagram outreach APIs are not available/authorized to this product); the workflow is create → edit (bounded server-side revision history) → submit for HUMAN approval → approve/reject → copy & mark handed off. Platform-specific hard character limits enforced on create and every edit (LinkedIn connection note 300 / DM 8000; Instagram DM 1000). Tenant isolation on every read/write (cross-tenant → not-found). Handoff is impossible without human approval (the boundary test). Additive migration `20261230140000_social_draft_library` (apply/rollback verified). Tests: `tests/unit/social-drafts.test.ts` (16) — limits, lifecycle, forbidden transitions, history, isolation. Account-connection lifecycle reuses the existing `connected-accounts` surface (LinkedIn/Instagram already reported there as `provider_blocked` honest status). NOT implemented (honest): automated publishing (by design), delivery/failure tracking for social (no authorized integration exists).
- **Local verification on this head:** tsc 0 errors; ESLint 0 errors; focused+related 10 files / 180 tests green; final clean full suite **3949 passed / 19 failed / 6 skipped** — the 19 failures are exactly the documented environment-dependent set (18 `auth-api` HTTP tests requiring the CI-started dev server + 1 sandbox-path SAFETY guard), zero regressions; migration apply/constraint/rollback verified for both new migrations. Exact-head CI on the pushed SHA recorded after the run.
- **Phase status unchanged:** Phase 1 / #150 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 / #151 IN PROGRESS (owner-authorized early start); Phases 3-10 NOT STARTED. No issue or milestone closed by this entry.

## CI repair slice — NEW-01 test-boundary fixes on 35ebd406 — 2026-12-30

- **Scope:** fix the failed CI run [52723835617](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52723835617) on `35ebd406` (Vitest + TypeScript jobs failed; production build passed). All fixes are test-side; no runtime/product code changed; no assertion weakened; no gate removed.
- **Root causes (evidence: check-run annotations on the exact head + local reproduction on a fresh clone):**
  1. **37 `tsc --noEmit` errors**, all inside 35ebd406's new/rewritten tests: 31× TS2554 (an explicit `undefined as never` second argument passed to route handlers that take exactly one parameter — signup, verify-email, signin, gdpr/consent, payments/config-status, payments/validate-coupon); 1× TS2345 (`STAGE_ORDER.includes(column)` with `LeadStage[]` vs `string`); 1× TS2322 + 2× TS2741 (strategy fixtures missing `pagesFetched`, `reviews` as number where `LeadContext` declares string); 2× TS2353 (reply fixtures carrying `receivedAt`/`to` fields that do not exist on `EmailReplyData`).
  2. **Vitest failures in `tests/e2e/ai-flow.test.ts`** (annotations: Step 2 `expected false to be true` at :126; Step 3 `expected 50 to be 45` at :144): after the GDPR consent grant, `analyzeLead` still failed and refunded, so the credit balance stayed at 50. Root cause: `callZAI()`'s pre-flight `readZaiGatewayConfigStatus()` reads the HOST's `.z-ai-config` files (cwd → home → /etc). CI runners have none, so every Z-AI provider call fails fast with `CONFIGURATION_ERROR: z-ai gateway is not configured` → clean analysis failure + refund. The defect was invisible locally because this sandbox happens to have `/etc/.z-ai-config` (platform tooling) — the test was not hermetic. The same latent gap made `tests/load/ai-load.test.ts` a silent no-op on CI (all 20 concurrent analyses died at the provider boundary before exercising the charge/refund/cache paths the smoke exists to bound).
- **Fixes:**
  - Removed the extra second argument at the 31 flagged call sites (handlers `POST(request)` / `GET(request)` take exactly one argument; genuine two-argument `[id]` handler calls untouched).
  - `pipeline-board-grouping.test.ts`: membership check through a `readonly string[]` view (derived board columns may legitimately be non-UI values — same assertion, honest types).
  - `prospect-strategy-step.test.ts`: fixtures aligned with the real `LeadContext` / `PipelineResearch.dataSources` contracts (`reviews: '40'`; `pagesFetched` present on both fixtures).
  - `reply-handler-canonical-write.test.ts`: removed fixture fields that do not exist on `EmailReplyData`.
  - `ai-flow.test.ts` + `ai-load.test.ts`: mocked `@/lib/ai/zai-gateway-config` (`resolved: true`, `hasToken: true` — no secret material) using the repo's established convention (`tests/unit/provider-routing.test.ts`, `src/__tests__/lib/ai-consent-gate.test.ts`), making the Z-AI boundary hermetic on secretless CI runners. Consent gate (Step 1 fail-closed), exact-charge assertions, score clamping and replay assertions unchanged.
- **Verification (this sandbox, Node 24):** `tsc --noEmit` clean (0 errors; requires `--max-old-space-size=3072`, CI grants 4096); ESLint 0 errors / 20 pre-existing warnings; full Vitest suite **3890 passed / 19 failed / 6 skipped** with **zero failures in the new E2E/load/unit suites**; the 19 failures individually re-evaluated as required: 18× `tests/integration/auth-api.test.ts` HTTP tests **pass when the CI-started dev server is running** (verified against a local `next dev` on an isolated HTTP DB), and 1× `subscription-persistence` SAFETY guard asserts the test DB path does not contain `/home/z/my-project` — an artifact of this sandbox's clone location, not a code defect (passes on CI runners, proven at 3ba56ed). Migration apply/rollback verification: 22/22 assertions via a local python-sqlite3 replica of `scripts/verify-workspace-seat-migration.sh` (sqlite3 CLI is absent in this sandbox; CI runs the script itself).
- **Production build:** not run locally (sandbox memory limit — recorded precedent); no runtime code changed in this slice, and the build job passed on 35ebd406. Exact-head CI on the pushed head is the authoritative gate; result recorded on the NEW-01 issues after the run.
- **Phase status unchanged:** Phase 1 / #150 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 / #151 IN PROGRESS (owner-authorized early start); Phases 3-10 NOT STARTED. No issue or milestone closed by this entry.

## NEW-01 completion slice — display safety, vocabulary policy, strategy wiring, honesty & consolidation fixes — 2026-12-30

- **Scope:** completes the NEW-01 remaining gaps (§2.1/§2.2/§2.3 of the outstanding-work requirements) on top of the first slice at `3ba56ed14`. Every change is a verified-defect fix or an owner-decision record; no ambiguous value was remapped, no control weakened.
- **§2.1 board display safety (owner requirement: "no stage may disappear from the UI because its backend value is not included in the board's column mapping"):** new pure module `src/lib/pipeline-board-grouping.ts` (unambiguous alias folding + DERIVED columns for unmapped values, ordered by canonical lifecycle position); `pipeline-tab.tsx` renders base + derived columns (meeting stages, `interested`, any legacy value stay visible); `interested` added to the UI `LeadStage` union + label/color maps (its badge previously rendered blank); "Won" stat counts `won` + `closed_won`. Regression: `tests/unit/pipeline-board-grouping.test.ts` (9). Whether the board gains a DEDICATED persistent meeting column remains the owner product decision — recommendation delivered in REQUIREMENTS-TRACEABILITY.md (NEW-01 §2.1: recommend YES, positioned after Discussion/before Proposal, scheduled vs completed distinguished by badge) — implemented only after owner approval.
- **§2.2 legacy vocabulary policy:** `STAGE_VALUE_POLICY` + `classifyStageValue()` in `lead-stage-vocabulary.ts` — every audited value classified (canonical / unambiguous_alias / ambiguous_legacy awaiting owner decision / invalid) with writer evidence. Write boundaries unified: PATCH/PUT `/api/leads/[id]` now validates via the canonical vocabulary (previously rejected `interested`/meeting stages while accepting `discussion`); `workflow-executor` move step validates + normalizes (previously raw-write of any saved targetStage); `workflows-tab` builder offers canonical stages only; `lead-discovery/reply-handler` positive branch no longer double-writes `replied_positive` then canonical `replied` (contradictory intermediate state). Ambiguous values (`replied_positive/negative/neutral`, `awaiting_reply`, `discussion`, `qualified`, `enriched`, `outreach_ready`, `no_contact`, `outreach_sent`) keep their writers and read-tolerance — owner decision required before any remap; proposal_pending's only writer died with the deleted `meeting/meeting-service.ts`. Tests: `tests/unit/stage-value-policy.test.ts` (7), `lead-patch-stage-canonicalization.test.ts` (17), `reply-handler-canonical-write.test.ts` (2), `workflow-move-stage-validation.test.ts` (4).
- **§2.3 strategy report wiring:** `runStepStrategy` (observed/inferred opportunity report) was implemented but never invoked. Now wired as pipeline STEP 3b: additive migration `20261230120000_prospect_pipeline_strategy_step` (`step3bStrategyJson` nullable column); `runProspectPipeline` runs it inside the SAME flat 7-credit run (no new billing event) with deterministic fallback on AI/consent failure; `getLatestPipelineForLead` returns `strategy`; UI "How We Can Help" card (opportunities with observed/inferred, qualification, prioritization, service mapping, decision-maker). Tests: `tests/unit/prospect-strategy-step.test.ts` (5, evidence-discipline guardrails + honest insufficient-data path without AI call) + 12-stage E2E extension (honest insufficient-data strategy persisted for the unresolvable-website lead; `3b` step status; numeric currentStep).
- **§2.3 analyze-website honesty:** the route previously asked the LLM to "make educated assessments" about a site it never fetched. Now runs the MEASURED website scorer (the same one discovery/company-research use), maps measured signals to the response, uses the LLM only to word a summary grounded in the measured JSON, and returns an explicit `basis: 'measured' | 'unreachable'` — unreachable sites get an honest result with NO fabricated scores and NO AI call. Tests: `tests/unit/analyze-website-honesty.test.ts` (8).
- **§2.3 meeting tree consolidation:** deleted verified-dead `src/lib/meeting/meeting-service.ts` (2,933 lines) + `meeting/platform-adapter.ts` (529 lines) — zero importers across src/tests/scripts (import matrix produced first). Unified the completion transition: `meetings/crm-sync.ts` `MEETING_STAGE_TRANSITIONS.completed` now persists canonical `meeting_completed` (previously jumped to `negotiation`, so the SAME business event produced two different lead stages depending on route). Fixed `processDueReminders` duplicate in-app notification (direct `db.notification.create` + `sendNotification` both persisted a row). The remaining two-tree split is LIVE architecture (approval-engine vs policy-engine) — full structural merge remains a tracked owner decision (documented in docs/kt/CODEBASE-OVERVIEW.md). Tests: `tests/unit/meeting-tree-consolidation.test.ts` (4).
- **Billing-integrity defect found during the stub completion (§23):** `lead-analysis-engine`'s failure refunds called `deductCredits` with a NEGATIVE cost, which `deductCredits` rejects (`cost must be > 0`) — failed or consent-blocked analyses permanently kept the 5-credit charge. Both refund sites now use the real `refundCredits` API. Verified by `tests/e2e/ai-flow.test.ts` (consent-blocked attempt refunded, exactly one charge for the successful analysis).
- **§2.3 empty E2E stubs completed with real coverage** (service/route level — the repo has no browser automation in its test infrastructure): `signup-flow` (6, real routes: validation, duplicate, OTP, lockout, session), `lead-flow` (5, create→detail→notes CRUD→canonical moves→cross-tenant denial), `workflow-flow` (7, real create/activate/Run-Now/execution-history/flat-fee billing, Pro-entitlement path), `ai-flow` (4, REAL consent gate fail-closed → GDPR consent grant → analysis → exact credit charge → withdrawal re-blocks), `payment-flow` (4, sandbox/mock provider boundary: admin-gated config, coupon validation, brute-force-safe unknown-code handling), `onboarding-flow` (already mock-real; verified green), loads: `ai-load`, `queue-load`, `websocket-load`, `analytics-load` (bounded concurrency smokes through real production code). Zero `expect(true).toBe(true)` remain.
- **Local verification (this environment, fresh clone of `test` @ `3ba56ed14` + this slice):** full touched-area regression 35 files / 291 tests all passed; focused NEW-01+related 13 files / 96 tests; flows+loads 8/8. Full-suite/tsc/lint/build are delegated to exact-head GitHub CI as the authoritative gate — this sandbox's node_modules is repeatedly wiped by an external process mid-run (documented environment instability; local full-suite results would be unreliable, not evidence). No new unexplained failures introduced; all previously-recorded environment-dependent failures (auth-api needs CI dev server; subscription-persistence sandbox-path assertion) unchanged in scope.
- **Phase status unchanged:** Phase 1 / #150 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 / #151 IN PROGRESS (owner-authorized early start); Phases 3-10 NOT STARTED. NEW-01 parent/child acceptance decisions recorded separately on the issues after exact-head CI.

## NEW-01 / EXP-01 core 12-stage workflow integrity slice — 2026-12-30

- **Scope:** first expansion work package (parent #207, children #219–#222, milestone #31). Verified-defect fix + regression coverage, NOT a rebuild: the 12-stage lifecycle implementation was audited end to end first (exact files/functions/routes/tests mapped per stage); only verified gaps were fixed.
- **Verified defect (contradictory stage states):** `Lead.stage` was written by four disjoint vocabularies — pipeline-service DEFAULT_STAGES, the UI `LeadStage` union (`proposal`, `won`, `lost`, `discussion`), reply/meeting writers (`meeting_scheduled`, `meeting_completed`), the autonomous engine (`meeting_booked`), and the deals-create route (`proposal`). Values written outside the seeded pipeline vocabulary silently vanished from pipeline buckets (contradictory partial states — EXP-01.3/EXP-01.4 invariant).
- **Fix (smallest complete vertical slice):** new canonical module `src/lib/lead-stage-vocabulary.ts` (canonical stages = seeded DEFAULT_STAGES + the two meeting stages real writers persist; only the four UNAMBIGUOUS aliases `proposal→proposal_sent`, `meeting_booked→meeting_scheduled`, `won→closed_won`, `lost→closed_lost` are normalized; ambiguous legacy values like `replied_positive`/`discussion` are rejected at write and preserved on read, pending an owner vocabulary decision). Wired into: `pipeline-service.moveLeadToStage` (unknown stage → `success:false` → route 400; idempotent no-op preserved), deals-create route (writes canonical `proposal_sent` — previously UI-only `proposal` — and the canonical pre-proposal gate now includes the post-meeting stages it previously skipped), `autonomous-outreach-engine` (trigger target `meeting_booked` → `meeting_scheduled`; `determineNextStage` exported for tests, forward-only semantics preserved). UI display safety only (no layout/behavior change): `STAGE_LABELS`/`STAGE_COLORS`/`STAGE_CHART_COLORS` cover the canonical values, and the pipeline board groups canonical values onto existing columns via the same unambiguous aliases; `STAGE_ORDER` (which columns exist) is unchanged — adding a meeting column is an owner product decision, recorded as a remaining gap.
- **Notification contract follow-on (Part C class):** a producer/consumer audit of every `createNotification*` call site found exactly one further established type missing from `notification-service.ts`: `ai_analysis_complete` (emitted by prospecting/pipeline, autonomous-sdr-pipeline ×2 and gap-analysis-service; already typed in `notification-engine.ts` and `use-live-ai.ts`). Added to the union + validation set; no unrelated types added.
- **E2E acceptance coverage (EXP-01.4 definition of done):** new `tests/e2e/twelve-stage-lifecycle.test.ts` (11 tests) walks ONE lead through all 12 stages through real routes/services with the AI boundary mocked (established pattern; consent/rate/credit gates keep their own suites): signup→discover→research (measured provenance)→evidence-backed gaps→opportunity match/pitch→4-dimension explainable score→draft outreach (never sent)→reply classification→meeting scheduled/completed→canonical pipeline move (idempotent, cross-tenant denied, unknown stage 400)→proposal (grounded content, canonical `proposal_sent`)→close (`closed_won`, replay-safe). Cross-stage invariants asserted: single lead identity across every artifact, canonical stage sequence, event-typed history coverage, no duplicate activities on replays.
- **New/updated tests (42 total):** unit suites `lead-stage-vocabulary` (6), `move-stage-canonicalization` (8), `deal-proposal-stage-canonicalization` (9), `autonomous-engine-stage-targets` (4), `notification-service` contract list extended with `ai_analysis_complete`; e2e `twelve-stage-lifecycle` (11).
- **Local verification (this environment, clone at `/home/z/my-project/aqos` on `test` @ `48ae9074` + this slice):** focused+related 97/97 passed (13 files: notification, workflow integration, all 5 new suites, deal/meeting/lead-analysis/notification tenant isolation); full Vitest suite **3,940 passed / 19 failed / 6 skipped** vs the pre-slice baseline 3,898/19/6 — the same 19 known environment-dependent failures (`auth-api` needs the CI-started dev server on 127.0.0.1:3000; `subscription-persistence` asserts the test DB path does not contain this sandbox's clone root `/home/z/my-project`); zero new failures; `tsc --noEmit` clean; ESLint clean on all changed files; production build attempted and killed by the sandbox memory limit (OOM, same as the previous recorded attempt) — exact-head CI runs the production-build job.
- **Verified as already working (no rework):** single `Lead` row identity across all 12 stages; discovery source tracking (`sourceUrl`, `discoveredVia`, `verificationStatus`, `discoveryJobId`); research provenance (`dataSources`, websiteFetched/webSearchUsed, measured website score); evidence-required gap findings; explainable 4-dimension scoring with persisted explanations; draft-only outreach persistence with no external side effect; human-approval gates, credits, quotas, entitlement and consent controls all intact (none removed or weakened).
- **Remaining NEW-01 gaps (documented, not fixed — need owner decision or separate package):** ① board/pipeline column set does not include the meeting stages (leads at `meeting_scheduled`/`meeting_completed` stay off the board pending an owner decision on a meeting column); ② ambiguous legacy stage values (`replied_positive/negative/neutral`, `awaiting_reply`, `discussion`, admin CRM `won/lost`, legacy `proposal_pending`) need an owner vocabulary decision; ③ `runStepStrategy` (observed/inferred opportunity report) is implemented but unwired; ④ `POST /api/leads/[id]/analyze-website` returns LLM inference without fetching the site (honesty gap vs the measured pipeline path); ⑤ legacy `src/lib/meeting/` vs `src/lib/meetings/` duplicated trees diverge (incl. stage transition maps); ⑥ no e2e stub cleanup (`lead-flow`, `ai-flow`, `workflow-flow`, `payment-flow`, `signup-flow`, `onboarding-flow`, `tests/load/*` assert nothing — pre-existing).
- **Phase status unchanged:** Phase 1 / #150 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 / #151 IN PROGRESS (owner-authorized early start); Phases 3–10 NOT STARTED. No issue or milestone closed by this entry; NEW-01 parent/child acceptance decisions recorded separately on the issues after exact-head CI.

## Workflow-notification contract defect fix — 2026-12-30

- **Scope:** defect fix identified during local test execution (not a phase; no phase status changes). The workflow engine emits `workflow_completed`/`workflow_failed` through `createNotificationOnce`, but `src/lib/notification-service.ts` did not recognize those types in its `NotificationType` union or `VALID_NOTIFICATION_TYPES`, and `tests/integration/workflows-integration.test.ts` had an incomplete Prisma notification double.
- **Contract alignment (evidence: producer/consumer audit on this head):** added the ten types that production code actually emits through the service's creation functions and that the established consumer surfaces (`src/lib/store.ts`, `notification-realtime.ts`, `notification-center.tsx`, `notifications-tab.tsx`) already recognize: `workflow_completed`, `workflow_failed`, `discovery_completed`, `discovery_failed`, `campaign_completed`, `campaign_failed`, `api_key_created`, `api_key_revoked`, `credit_critical`, `system_failure`. No unrelated types were added; `gmail_reply`/`stage_change`/`meeting_scheduled` literals are LeadActivity/message metadata types, not notification-service types, and were excluded.
- **Idempotency hardening:** `createNotificationOnce` now fails closed when the dedupe lookup itself fails (returns `{ id: null, duplicate: false }`, does not create). Rationale: the documented contract is "at most once" per dedupe key; the previous create-anyway fallback could produce duplicates on retry, silently weakening the guarantee. Documented in the function's JSDoc.
- **Test double repair (`tests/integration/workflows-integration.test.ts`):** added `notification.findFirst` (default `null` for dedupe lookups); `notification.create` now returns a realistic persisted row (`id`, `userId`, `type`, `title`, `message`, `read`, `actionUrl`, `metadata`, `deliveredVia`, `createdAt`) and resets safely between tests; `publishEvent` double returns a promise (the service calls `.catch()` on it); `checkExecutionLimit` is re-pinned per suite because mock implementations persist across describes.
- **New/updated tests:** completion now asserts a `workflow_completed` notification is persisted for the executing user with the `wfexec:<executionId>:completed` dedupe key; replay/retry dedupe prevention; persistence-failure isolation (execution still completes); dedupe-lookup-failure fail-closed; new focused suite `tests/unit/notification-service.test.ts` (9 tests: full type contract without warnings, unknown-type warning retained, persisted projection, persistence failure, once-per-key, dedupe window scoping, no-key direct create, fail-closed lookup, null-id on persistence failure).
- **Cron test correction:** the local simplified helper in the workflow integration suite used host-local `getHours()`/`getMinutes()` against UTC instants (timezone-dependent, unpushed locally before); it now uses `getUTCHours()`/`getUTCMinutes()`, is documented as NOT the production scheduler, and a bridge test asserts the same expression through the real `shouldFireSchedule()` (UTC timezone, catch-up window) from `src/lib/workflow-triggers.ts`.
- **Local verification (this environment):** focused suites 28/28 passed (`tests/unit/notification-service.test.ts`, `tests/integration/workflows-integration.test.ts`); related suites 99/99 passed (`tests/unit/workflows.test.ts`, `tests/unit/workflow-schedule-timezone.test.ts`, `tests/unit/notification-tenant-isolation.test.ts`, `src/__tests__/lib/workflow-engine-reliability.test.ts`, `src/__tests__/lib/workflow-batch-execution.test.ts`); ESLint clean on changed files; `tsc --noEmit` clean (with `--max-old-space-size=3200`).
- **Full local suite:** 3,898 passed / 19 failed / 6 skipped (241 files). Both failing files are environment-dependent and unrelated to this change: `tests/integration/auth-api.test.ts` (17 failures) requires the live dev server CI starts on `127.0.0.1:3000` (`ECONNREFUSED` locally); `src/__tests__/persistence/subscription-persistence.test.ts` (2 failures) asserts the test DB path does not contain `/home/z/my-project`, which is this sandbox's clone root. Exact-head CI is the authoritative gate for both.
- **Local production build:** attempted; killed by the sandbox memory limit (exit 137, OOM). Not a product defect; exact-head CI runs the production-build job.
- **Phase status unchanged:** Phase 1 / #150 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 / #151 IN PROGRESS (owner-authorized early start); Phases 3–10 NOT STARTED. No issue or milestone closed by this entry.

## Phase 2 expanded provider-call audit — 2026-12-28

- **Audited branch head:** `68701e64b1ed0a37ddb6a808da271d5675dbc467`; the exact-head source/test suite passed CI run [#52329217480](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52329217480). The previous documentation head `68701e64b1ed0a37ddb6a808da271d5675dbc467` passed exact-head CI [#52331445491](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52331445491).
- **Known lower bound: 42 direct model-completion callsites outside the canonical provider adapter, across 23 files.** This resulted from a path-filtered static scan of 209 AI-related API route candidates and 190 AI/service/library candidates. It is not a claim that every source file in the repository was scanned.
- **29 library callsites across 12 files:**
  - `src/lib/ai/meeting-assistant.ts` — 1
  - `src/lib/autonomous-outreach-engine.ts` — 3
  - `src/lib/autonomous-outreach.ts` — 1
  - `src/lib/calendar/calendar-service.ts` — 1
  - `src/lib/competitor-intelligence-service.ts` — 12
  - `src/lib/gap-analysis-service.ts` — 1
  - `src/lib/lead-discovery-service.ts` — 3
  - `src/lib/lead-enrichment-service.ts` — 1
  - `src/lib/reply-intelligence.ts` — 2
  - `src/lib/screenshot-service.ts` — 1
  - `src/lib/vector-search-service.ts` — 1
  - `src/lib/workflow-executor.ts` — 2
- **13 API-route callsites across 11 files:**
  - `src/app/api/autonomous/campaign/parse/route.ts` — 1
  - `src/app/api/calendar/ai-book/route.ts` — 1
  - `src/app/api/discovery/parse-intent/route.ts` — 1
  - `src/app/api/leads/[id]/analyze-website/route.ts` — 1
  - `src/app/api/leads/[id]/analyze/route.ts` — 1
  - `src/app/api/leads/[id]/deals/route.ts` — 1
  - `src/app/api/leads/[id]/explain-scores/route.ts` — 1
  - `src/app/api/leads/[id]/outreach/route.ts` — 2
  - `src/app/api/leads/discover/suggestions/route.ts` — 1
  - `src/app/api/sales-assistant/route.ts` — 2
  - `src/app/api/workflows/ai-generate/route.ts` — 1
- The intended Z-AI direct completion inside `src/lib/ai/ai-provider.ts` is the canonical platform adapter and is excluded from the bypass count. The separate platform SDK `web_search` / `page_reader` tool invocations are also not counted as chat completions, but remain platform-tool/credential-spend paths that must be governed.
- **Conclusion:** universal BYOK-first routing and a single enforced platform-managed spend/opt-in boundary are **NOT COMPLETE**. Provider-omitted calls in the central abstraction still retain a legacy fallback chain beginning with Z-AI; the 42 listed direct calls bypass central provider routing entirely.
- **Do not mass-rewrite these calls by guessing.** The product has no owner-approved default BYOK provider rule for users with multiple active keys and no explicit platform-managed credential opt-in/eligible-plan mapping. Choosing Z-AI for every call could consume platform funds without explicit consent; choosing an arbitrary BYOK key could execute under a provider/model the user did not select.
- Existing per-user credit/entitlement checks, retries, concurrency bounds and stop conditions are not removed. They prevent uncontrolled spend and execution; bypassing them would make the product less safe, not more complete.
- This audit is static source evidence only. No live AI call, provider-key validation, paid inference or production environment was accessed.


## Phase 2 provider-routing audit — 2026-12-28 (latest verified implementation head)

- **Exact source/test head:** `60fdbbba17a66baa663c5fd5de302318434029f6` on `test`.
- **Exact-head CI:** [run #52329217480](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52329217480) — **SUCCESS** on this exact SHA: full Vitest unit/integration suite, TypeScript + ESLint, and production build.
- **Phase gates:** Phase 1 / issue #150 remains **IN PROGRESS — NOT COMPLETE / NOT ACCEPTED**. Phase 2 / issue #151 remains **IN PROGRESS — OWNER-AUTHORIZED EARLY START**. Phases 3–10 remain **NOT STARTED**. PR #160 is open and unmerged; no merge/deployment/production approval is implied.
- **New central-boundary fix:** `src/lib/ai/ai-provider.ts::executeAICompletion` resolves the saved per-user BYOK credential for an explicitly selected non-Z-AI provider when the caller did not already pass a request-scoped credential. A saved inactive/invalid/corrupt row remains authoritative and fails closed rather than falling through to an environment key.
- **Regression evidence:** `tests/unit/provider-routing.test.ts` now covers explicit-provider BYOK taking precedence over a configured platform environment key, inactive BYOK blocking the call, and two concurrent users receiving their own different saved credentials at the central execution boundary. It also asserts no platform Gemini environment key is mutated. The latest exact-head CI run above passed.
- **Z-AI distinction:** user-supplied Z-AI keys and Z-AI per-user model preferences are rejected by `user-ai-provider-service.ts`; the repository defines Z-AI as a platform SDK gateway, not a BYOK API-key adapter. This does **not** establish that a user has opted into platform-funded inference.
- **Important remaining call-path gap:** the current resolver is not a universal BYOK-first routing policy. When `request.config.provider` is omitted, the legacy fallback chain begins with `z-ai`; that can use the platform gateway before any saved conventional provider key is considered. A targeted scan also found **10 direct `zai.chat.completions.create()` callsites in five legacy service files** that bypass `executeAICompletion`:
  - `src/lib/autonomous-outreach-engine.ts` — company research, reply classification, stage validation.
  - `src/lib/autonomous-outreach.ts` — outreach generation.
  - `src/lib/lead-discovery-service.ts` — evidence enrichment, sub-locality generation, lead extraction.
  - `src/lib/lead-enrichment-service.ts` — lead data extraction.
  - `src/lib/reply-intelligence.ts` — full reply analysis and intent classification.
  These are unresolved acceptance blockers, not claimed fixes. Direct Z-AI web-search/page-reader tool invocations also remain platform-SDK calls. Do not label the overall product BYOK-complete.
- **Policy needed before safe conversion:** the app has no approved default-provider rule for a user with multiple active BYOK providers, and platform-managed provider opt-in/plan entitlement mapping is not specified. Do not pick an arbitrary provider or silently continue platform spend. These paths need an owner-approved selection/consent contract first.
- **Remaining Phase 2 blockers:** workspace-shared credential ownership/role/lifecycle; dedicated encryption key and safe key-rotation/legacy-cipher migration; token/provider/model usage attribution; trustworthy provider/model pricing and pre-call hard spend ceilings; provider-specific limits; additional cross-tenant orchestration/agent tests; independent review; local checkout and authenticated browser verification.
- **Usage/cost truth:** existing `UsageTracking` records request counts, not the actual provider/model/token split. `recordTokenUsage()` / `AiCostRecord` are not wired into central provider execution; the legacy price map and average fallback are not suitable as billing truth. The existing $10/day and $200/month settings are post-record alert defaults, not hard pre-call ceilings.
- **Verification boundary:** no live provider validation, paid inference, production secret/database access, local Mac checkout test, authenticated two-account browser flow, merge or deployment was performed. CI is mock/automated verification only and does not prove V4/V5/V6 live behavior.

This checkpoint supersedes older pending-CI statements below; earlier checkpoints are retained as historical records.

## Phase 2 provider-control-plane progress — 2026-12-28

- **Phase status:** IN PROGRESS — OWNER-AUTHORIZED EARLY START. Phase 1 / issue #150 remains IN PROGRESS — NOT COMPLETE / NOT ACCEPTED under the narrow owner exception; no Phase 1 requirement has been waived. Phase 3–10 remain NOT STARTED.
- **Implementation/test head before this documentation checkpoint:** `070955f607cae6507d4968f7efe4763782a9352a` on `test`. PR #160 remains open and unmerged. Current exact-head CI run [#52316343410](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52316343410) was queued/pending at checkpoint time; no CI pass is claimed.
- **BYOK resolver:** `src/lib/ai/user-ai-provider-service.ts` now treats any saved per-user BYOK row as authoritative. Inactive, invalid and undecryptable saved credentials fail closed; they cannot silently switch execution or provider-settings availability to a platform key.
- **Provider status projection:** `src/app/api/integrations/ai-providers/route.ts` uses the same availability resolver as execution, avoiding a UI/API state that says a platform key is available when a failed BYOK row blocks it.
- **Credential lifecycle:** new/replaced BYOK rows are stored as inactive with no validation timestamp. Only the explicit validation path may resolve an inactive saved key; normal inference stays blocked until a successful validation promotes the exact same encrypted credential version to active. The credential fingerprint is rechecked transactionally so a delayed validation result cannot activate a newer replacement.
- **Atomic audit:** connect/replace, preference changes, disconnect, successful validation and invalidation now write actor-attributed audit events inside the same Prisma transaction as the associated state mutation. Audit failure aborts the mutation. Audit payloads contain provider/state metadata and masked hints, not raw API keys.
- **Stale-result protection:** both successful and failed provider responses are bound to the encrypted credential version they used. An old call cannot activate or invalidate a newly rotated credential.
- **Diagnostics:** common provider key/bearer/token/secret/URL-credential patterns are redacted before provider failure text is returned from central AI execution, returned by the provider validation API, or stored as provider health diagnostics. Added focused unit tests.
- **Automated tests added/expanded:** `tests/unit/agent-encryption.test.ts`, `tests/unit/ai-provider-validation-route.test.ts`, `tests/unit/ai-provider-configuration-route.test.ts`, `tests/unit/provider-routing.test.ts`, and `tests/unit/provider-secret-redaction.test.ts`. Tests cover inactive/invalid BYOK fail-closed behavior, per-user resolution, credential validation/activation, stale validation and stale invalidation after key replacement, atomic audit rollback, route availability projection, and diagnostic redaction. Results are pending exact-head CI.
- **Source-review evidence:** per-user AES-GCM credential storage and masked API projection already existed. The inspected orchestration/agent call paths pass request-scoped credentials and do not mutate `process.env` with per-user secrets. Provider usage/credit tracking exists in parts of the codebase but does not yet provide a complete provider-cost control plane.
- **Remaining Phase 2 acceptance blockers:**
  1. Managed platform credential access still lacks a specified user opt-in and plan-entitlement mapping. Existing environment credentials can be selected when no BYOK row exists; do not infer which plans may spend platform funds or invent the opt-in policy.
  2. `UserAIProvider` is user-scoped; workspace-shared credential ownership, admin visibility, role rights and lifecycle are not specified/implemented.
  3. `src/lib/crypto/encryption.ts` still has AUTH/JWT/static fallback key behavior. Dedicated key configuration and rotation/key-ring/migration must be resolved against existing ciphertext. Production/local secret configuration has not been accessed; do not break decryption by simply changing the key.
  4. `recordTokenUsage()` / `AiCostRecord` are not wired into the central provider execution path. Current model pricing is a small legacy table, unknown models use an average estimate, and `checkBudgetAlert()` is alert-only/post-record. No reliable provider/model cost ledger or pre-call hard spend ceiling is established. Do not claim the existing $10/day and $200/month alert defaults enforce spend.
  5. Provider-specific quotas/limits and authenticated cross-tenant concurrency evidence at orchestration and agent-runtime boundaries remain to be completed/reconciled with the existing rate/credit services.
  6. Exact-head CI, local verification, complete diff review and independent review remain pending.
- **No live provider credential validation, paid model request, production secret access, production change, merge or deployment was performed.** A validation endpoint can issue a real provider call when invoked; it was not invoked in this implementation session.

---

## Owner-authorized Phase 2 early-start exception — 2026-12-28

- **Owner instruction:** proceed to the next phase after Phase 1 blockers were reported. This is recorded as a narrow exception to the strict sequential start gate, not as a Phase 1 acceptance.
- **Phase 1 / #150:** IN PROGRESS — NOT COMPLETE / NOT ACCEPTED. Tenant/resource audit, single-instance audit transaction review, explicit owner policy decisions, existing database-preservation verification, two-account browser acceptance, payment sandbox verification where available, and fresh independent review remain outstanding as previously recorded.
- **Phase 2 / #151:** IN PROGRESS — OWNER-AUTHORIZED EARLY START. Work is authorized on test; this does not authorize merge or deployment.
- **Phase 3–10:** NOT STARTED. Phase 3 remains blocked until Phase 2 exits under its own acceptance criteria and exact-head CI.
- **Phase 2 initial source audit:** current code already contains encrypted per-user BYOK storage, request-scoped credential parameters, no per-user process.env mutation in the inspected execution paths, provider discovery, model preferences and masked API responses. The resolver still allowed an inactive/invalid saved BYOK row to fall through to a platform environment key. Fixed forward on test at source commit a7e397a0d1c90c7933490609da62556686cf22ec; regression tests added at d1e618349bc1138eb8701d9b8cd9cfbf31a9209f. The fix makes any existing saved BYOK row authoritative: non-active rows now fail closed, and availability checks report them unavailable even when a platform key exists.
- **Still open in Phase 2:** explicit managed-credential opt-in plus entitlement enforcement; user/workspace credential ownership boundaries; encryption-key fallback/rotation review; credential lifecycle audit coverage; provider usage attribution and cost/budget ceilings; provider-specific limits and safe diagnostics; cross-tenant concurrent execution tests at actual orchestration/agent call sites; final review, local checks and exact-head CI.
- **Policy discipline:** the plan/entitlement mapping for platform-managed AI credentials is not defined by issue #151 or the canonical entitlement matrix. Do not guess which plans should receive platform-paid credentials. Keep managed credential access fail-closed until an owner-approved entitlement mapping is established.
- **No phase or release gate is inferred as passed from source inspection alone.**

---

## Phase 1 owner-scope and security checkpoint — 2026-12-27

- **Phase status:** IN PROGRESS — NOT COMPLETE. Phase 2 remains NOT STARTED. No merge or deployment is authorized.
- **Owner scope amendment:** [FINAL-EXECUTION-RULE.md §8](docs/product/FINAL-EXECUTION-RULE.md) and [AGENTS.md §50](../../AGENTS.md) record the owner's functional-first, current-scale direction.
- **Owner delivery-priority clarification (2026-12-28):** satisfy explicit, approved client/user requirements securely and functionally at current scale; avoid speculative scaling, perfectionism, broad refactors or optimization without demonstrated need. This does not waive any requested feature, security/privacy/data-integrity criterion, regression test or required evidence. PostgreSQL-specific migration/concurrency, cross-process audit sequencing and horizontal-scale/load proof are **DEFERRED BY OWNER — SCALE READINESS**. Single-instance transaction integrity, current-database data preservation, functional authorization, invitations, local/two-account acceptance, sandbox payment verification where available, exact-head CI and independent review remain required.
- **Security fix committed:** `c4019895af3a82f7bc0e4a27066a8394fdb372d7` moves `resolveLeadForExecution(userId, leadId)` before the cached `LeadAnalysis` lookup in `src/lib/ai/lead-analysis-engine.ts`. A denied lead request now returns before the cache is read; the authorized owner's fresh-cache, zero-credit behavior is preserved.
- **Regression coverage:** `tests/unit/lead-analysis-tenant-isolation.test.ts` verifies denial before a fresh cached analysis can be read/returned, and verifies the owner cache-hit behavior and authorization-before-cache call order.
- **Exact source-head CI:** [run #52149138883](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52149138883) — **SUCCESS** on `c4019895af3a82f7bc0e4a27066a8394fdb372d7`: complete Unit and integration tests, TypeScript and lint, and Production build all completed successfully. This is GitHub CI evidence for the code head; local Mac/browser/live-provider evidence is not implied.
- **Review state:** all three previously-existing inline PR #160 review threads are resolved. A fresh `@codex review` was requested for the current PR head; a new independent review response has not yet been received.
- **Meeting-path correction:** `POST /api/meetings/[id]/prep` constrains meeting lookup by the authenticated user and checks linked lead/deal access before invoking meeting preparation. This path is classified as guarded, not as a confirmed cached-analysis vulnerability.
- **P0-1 remains partial:** the full 594-route API/service inventory is not classified. The 228 path-name candidates remain a review workload, not 228 confirmed vulnerabilities.
- **Unresolved owner policies:** bulk lead-export role/scope (owner-only vs active-workspace) remains unresolved; owner transfer/succession policy remains unresolved. Do not change either behavior by inference.
- **Functional P0-1 work still required:** complete resource/caller classification and regression coverage; audit single-instance transaction-aware audit call sites and ensure required security audit writes fail the business transaction rather than silently returning null; settle and implement the owner-approved export and owner-lifecycle policy; complete two-account authenticated browser invitation acceptance and existing-checkout verification; run available sandbox/test-mode payment webhook checks; complete final independent review and evidence mapping.
- **Database safety:** retain additive migration/backfill and data-preservation checks against the currently supported database. No production migration, destructive restore, live payment, real email, merge or deployment has been performed or authorized.
- **Audit chain note:** transaction-scoped `recordAuditEvent(..., tx)` already propagates failures so the caller transaction can roll back. The default non-transactional writer uses a process-local queue and can return null after persistent failure. Multi-process sequencing is deferred by owner; functional call-site/transaction classification is still open. Do not claim P0-2 accepted or start its phase work before P0-1 exits.

---

## Phase 1 P0-1 tenant/resource authorization audit — GitHub checkpoint 2026-12-26

- **Status:** IN PROGRESS — NOT COMPLETE. This checkpoint records a verified subset of the tenant/resource audit; it does not mark P0-1 complete.
- **Current `test` branch head:** `d3ded3f9bba04cab9e220063029f24f8c4cad067` (documentation-only checkpoint commit; no application source changed in this commit).
- **Source implementation head:** `3f83354cba4d3fe3d5f479da2e742231f5d04814`.
- **Current exact-head CI:** [run #51988338052](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51988338052) — SUCCESS on `d3ded3f9bba04cab9e220063029f24f8c4cad067`; TypeScript/ESLint, full Vitest suite and production build passed. Full suite: 3,838 passed, 6 skipped (227 files passed, 2 skipped).
- **Source-head CI:** [run #51986987284](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51986987284) — SUCCESS on source head `3f83354cba4d3fe3d5f479da2e742231f5d04814`.
- **Base:** `develop` remains `f76726d76528b5dda0e238c78be7c160a4aee679`; no merge or deploy performed.
- **Phase PR:** [#160](https://github.com/Hugs-4-Bugs/AQ-OS/pull/160), open and unmerged.
- **Exact-head CI:** [run #51986987284](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51986987284) — SUCCESS on this exact SHA. TypeScript, ESLint, production build and the complete Vitest suite passed. Test result: **3,838 passed, 6 skipped; 227 test files passed, 2 skipped (229 total)**. The workspace-seat/audit-chain migration apply/rollback fixture and isolated HTTP integration DB preparation also passed. The fixture is disposable CI evidence, not production restore or PostgreSQL evidence.
- **Forward-only tenant/resource fixes included in this source head:**
  - `src/app/api/deals/[id]/route.ts` — deal PATCH lookup/write and lead-stage side effects remain bound to the authorized lead owner or same non-null workspace; `tests/unit/deal-child-tenant-isolation.test.ts`.
  - `src/app/api/leads/[id]/reminders/route.ts` — reminder PATCH mutation is bound to both reminder ID and URL parent lead ID before any change; `tests/unit/reminder-child-tenant-isolation.test.ts`.
  - `src/lib/meetings/meeting-orchestration-service.ts` — reply-driven meeting orchestration uses the existing owner-only execution lead resolver before calendar or meeting side effects; `tests/unit/meeting-orchestration-tenant-isolation.test.ts`.
  - `src/lib/meetings/crm-sync.ts` — existing linked-resource access guard is enforced in the four CRM sync/completion/cancellation service entry points before linked CRM, meeting, audit or notification side effects; `tests/unit/meeting-crm-sync-tenant-isolation.test.ts`.
  - `src/app/api/notifications/[id]/route.ts`, `src/app/api/notifications/[id]/read/route.ts`, `src/app/api/notifications/mark-read/route.ts`, and `src/lib/notification-engine.ts` — single-item mutations carry the authenticated owner predicate into the write itself; zero-row conditional writes do not emit subsequent audit/realtime side effects; `tests/unit/notification-tenant-isolation.test.ts`.
- **Audit scope remains partial:** the 594 API route tree and 228 name-filtered candidates still require classification; 228 is a candidate workload, not 228 confirmed defects. A number of reviewed categories are correctly user-owned or have explicit public/share semantics and were left unchanged.
- **Unresolved owner decision:** the tenant inventory's lead-export table allows optional workspace scope while its detailed note says lead exports should remain owner-only. Lead export behavior was not changed. The owner must resolve this conflict before that part of the inventory can be accepted.
- **Other outstanding P0-1 evidence:** exhaustive classification of every workspace-owned API/service/cache/file/key/report/workflow/memory entry point; final current-head diff review; independent review of the latest final diff (the connected review service reported its usage limit); and the export-policy decision.
- **Not verified here:** local Mac checkout/status or tests, authenticated two-account browser acceptance, real invitation email delivery, live payment/provider actions, PostgreSQL concurrency, production migration/restore, and production operation. No local checkout, database, environment file, secret, real email, payment or production resource was accessed or changed.
- **Phase gate:** P0-1 remains IN PROGRESS; do not start P0-2 until the tenant/resource inventory and its decisions have been completed and evidenced. Phase 1 remains IN PROGRESS / NOT COMPLETE; Phase 2–10 remain NOT STARTED.

## Phase 1 GitHub checkpoint — 2026-12-14 (exact test branch head)

- Branch: `test`; exact head: `c6be8e4616a6a5b0dad0cc464d3fc438df140471`.
- PR: #160 → `develop`, OPEN and DRAFT; intentionally not merged.
- Exact-head CI: run #49268515096 PASSED on this SHA. Unit/integration suite, TypeScript/ESLint and production build passed; seat migration apply/rollback and isolated HTTP integration DB preparation passed in the test job.
- Verified code additions since earlier checkpoint: active-membership enforcement for shared leads, workspace-bound API keys and central `getAuthUser()`; persisted membership role is authoritative for workspace requests (global `super_admin` preserved).
- Earlier implementation checkpoints remain: organization creator ownership; transactional seats/invitation lifecycle; invitation delivery contract and recipient validation; bearer token non-disclosure; expected invitation error mapping.
- CI scope is automated tests/build only. It does NOT prove live email delivery, real two-account browser flows, production restore, PostgreSQL concurrency or payment-provider reconciliation.
- Phase 1 status: **IN PROGRESS / NOT COMPLETE**. Phase 2: **NOT STARTED**.
- Outstanding acceptance: exhaustive tenant isolation across all workspace-owned APIs/resources and service entry points; audit completeness/atomicity and multi-process behavior; explicit owner-transfer/last-owner policy; production-like migration/restore rehearsal; PostgreSQL concurrency; live Stripe/Razorpay webhook/subscription reconciliation; real provider email and two-account browser acceptance; final docs/traceability review.
- GitHub collaboration: repository Discussions are disabled. Use PR #160 and issue #150 for decision/evidence tracking unless an authorized owner enables Discussions.
- No local Mac checkout, local DB, .env/secrets, live email, payments or production system was accessed or modified. Local testing remains intentionally deferred until code-level work is complete.

# AcquisitionOS — Phase Execution Ledger

**Implementation branch:** `test`  
**Base branch:** `develop`  
**Policy:** Strict sequential execution. No phase N+1 work begins until phase N meets all acceptance criteria and exact-head required CI is green.  
**Phase 0:** Baseline/evidence inventory recorded as complete for planning purposes; implementation verification continues per phase-specific evidence.  
**Last updated:** 2026-12-13

## Global gate

For every phase, record requirement-to-code-to-test mapping, additive/reversible migrations, security/privacy review, complete diff review, local/static test evidence, focused PR, exact tested commit SHA, all required GitHub Actions results, issue updates, docs/manifest updates, blockers and explicit exit decision. A missing or unavailable check is BLOCKED, never passed. Failed CI must be fixed on `test` and rerun on the new exact head. Do not proceed to the next phase on a red, stale, pending, skipped-required, cancelled, or partial CI run.

## Phase status

| Phase | Scope | Issue | Status | Exit gate |
|---|---|---:|---|---|
| 1 | Multi-tenant foundations, RBAC, seats | #150 | IN PROGRESS | Not met — local Mac verification, full tenant-resource audit, remaining transition/audit evidence and operational migration plan pending |
| 2 | Provider credential and usage control plane | #151 | NOT STARTED | Blocked until Phase 1 is COMPLETE (CI GREEN) |
| 3 | Apollo-first discovery and MillionVerifier email verification | #152 | NOT STARTED | Blocked until Phase 2 is COMPLETE (CI GREEN) |
| 4 | Razorpay-first India billing, Stripe fallback, ledger and webhooks | #153 | NOT STARTED | Blocked until Phase 3 is COMPLETE (CI GREEN) |
| 5 | Governed skill chatbot and support handoff | #154 | NOT STARTED | Blocked until Phase 4 is COMPLETE (CI GREEN) |
| 6 | Parallel channels and AI pipeline evidence | #155 | NOT STARTED | Blocked until Phase 5 is COMPLETE (CI GREEN) |
| 7 | Product-wide data quality and provenance | #156 | NOT STARTED | Blocked until Phase 6 is COMPLETE (CI GREEN) |
| 8 | Abuse prevention and shared-IP fairness | #157 | NOT STARTED | Blocked until Phase 7 is COMPLETE (CI GREEN) |
| 9 | Autopilot safety and workflow reliability | #158 | NOT STARTED | Blocked until Phase 8 is COMPLETE (CI GREEN) |
| 10 | Release, legal and operations readiness | #159 | NOT STARTED | Blocked until Phase 9 is COMPLETE (CI GREEN) |

## Phase 1 evidence log

- Implementation branch: `test`.
- Initial phase implementation and follow-up changes exist on GitHub; see issue #150 for implementation notes.
- Current documentation-policy commits: workflow gate `7cf101a921ff03a491137eb47d64f51f1da9b1f5`; AGENTS gate `c7cb25d06c2c53faf3f78ad6e978891b90ffc398`.
- Latest test head must be re-read before every verification; these documentation commits do not constitute Phase 1 source-code verification.
- Latest exact-head CI: run #48722540627 passed on `563cc2d97e353ad11a3b4d3116a30d1cabb2693c`; TypeScript/lint, production build, complete Vitest suite, migration fixture and GitGuardian all passed.
- PR: #160 remains draft (`test` → `develop`): https://github.com/Hugs-4-Bugs/AQ-OS/pull/160.
- Real-SQLite evidence: concurrent final-seat reservations serialize to one success; stale seat-cap reservations are rejected; an admin membership in Workspace B cannot authorize Workspace A.
- Migration evidence: migration SQL apply/backfill and reverse-schema fixture passed in CI. This is a disposable fixture test, not proof of production DB migration or restore readiness.
- Local Mac verification: pending owner-controlled branch switch and local environment review; no local DB was changed.
- Remaining acceptance evidence: complete workspace-resource tenant isolation, all membership transition/counter invariants, audit completeness/atomicity, owner-transfer policy, operational migration/restore plan, and provider/billing live behavior.
- Phase exit decision: **NOT COMPLETE**.

## Per-phase evidence template

Copy this block into the relevant phase section and fill every field before exit:

- Status:
- Requirement IDs and acceptance criteria:
- Implementation commits and exact changed files:
- Database migrations and isolated apply/rollback evidence:
- Unit/integration/API/security tests (commands, counts, results):
- Static checks (typecheck, lint, build):
- PR URL and review findings:
- Exact tested head SHA:
- GitHub Actions workflow/run IDs and URLs; all required jobs:
- Local Mac verification evidence:
- Issue/discussion links and documentation/manifest updates:
- Live/production checks (verified or explicitly blocked):
- Remaining risks/blockers:
- Phase exit decision and rationale:


### Phase 1 — invitation recipient security follow-up (650cc42c00e8ae7cc01eb229fec7244326128ecc)
- PR: #160 (draft; `test` → `develop`): https://github.com/Hugs-4-Bugs/AQ-OS/pull/160
- Added `src/lib/invitation-recipient-guard.ts` to require a verified account email matching the invitation address (case-insensitive/trimmed comparison).
- Enforced the recipient guard inside the shared `acceptInvitation` transaction, before membership/seat changes.
- Applied the same guard to the legacy `/api/settings/team/accept` flow, which has its own acceptance transaction.
- Added `tests/unit/invitation-recipient-guard.test.ts` covering exact match, normalized match, mismatched email, unverified email and missing user.
- Exact branch head: `650cc42c00e8ae7cc01eb229fec7244326128ecc`.
- Tests: not executed in this GitHub-only session. CI: no workflow run returned for the exact head (push or pull_request query); therefore no green CI evidence exists.
- Phase 1 exit: **NOT COMPLETE**. Full RBAC, ownership invariants, audit coverage, two-workspace isolation, seat concurrency/downgrade and migration verification remain open.


### Phase 1 — additional route audit and authorization fixes (e60d056cf5902065fb3c258165d59c0c8c61dba4)
- Organization creation now checks for an existing active/suspended membership inside the creation transaction; the settings create endpoint also checks the persisted User.orgId inside the same transaction before creating the workspace.
- Invitation detail and resend authorization now requires an active owner/admin membership.
- Legacy team-invitation revoke no longer grants a bypass to the original inviter after they lose active workspace admin authority; it requires an active owner/admin membership.
- These are source changes only; no database was reset or mutated by these GitHub edits.
- PR #160 has advanced with the `test` branch; latest branch head: `e60d056cf5902065fb3c258165d59c0c8c61dba4`.
- Validation remains blocked: no Actions runs are being returned for either `push` or `pull_request` on the latest head; no local Mac runner is available to this session. The tests have not been executed here.
- Phase 1 remains **IN PROGRESS / NOT VERIFIED**. Do not start Phase 2.


### Phase 1 verification checkpoint — 2026-12-11

- Current implementation branch: `test`.
- Current exact source head: `563cc2d97e353ad11a3b4d3116a30d1cabb2693c`.
- PR #160 remains a draft and is intentionally unmerged.
- Exact-head CI run #48722540627: **SUCCESS** — https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/48722540627.
  - TypeScript: passed.
  - ESLint: passed.
  - Production build: passed.
  - Complete Vitest suite: passed.
  - GitGuardian: passed.
  - Workspace-seat migration apply/backfill and reverse-schema fixture: passed.
- Implemented on `test`:
  - Persisted active membership checks for workspace/team reads.
  - Transaction-scoped admin revalidation with a conditional membership write to serialize against demotion/deactivation.
  - Transaction-scoped authorization across invite creation/revoke/change-role and member lifecycle mutations.
  - Shared atomic seat reservation with a stale-seat-cap predicate.
  - Owner-plan seat-cap synchronization on upgrade, scheduled downgrade, trial expiry, refunds and subscription expiry. Existing members and already-reserved invites are grandfathered; new reservations obey the lower cap.
  - Invitation bearer tokens removed from general create/accept/role-change API responses; all discovered invitation response routes were reviewed.
  - Legacy invitation creation restricted to admin/member/viewer; legacy poisoned owner-role invitations are rejected at acceptance.
  - Owner and self-membership protection rechecked inside member mutation transactions.
  - Actor-attributed audit events added for invitation and member lifecycle actions.
- Added/expanded tests:
  - Active workspace read authorization.
  - Transactional admin guard including a simulated concurrent demotion.
  - Owner/self-management invariants.
  - Invitation token-safe projection.
  - Legacy invitation owner-role and malformed-email rejection.
  - Seat-plan synchronization and atomic reservation.
  - Real SQLite concurrent seat reservation, stale cap rejection and cross-workspace admin isolation.
- Important limitations:
  - SQLite concurrency tests do not prove behavior on a future PostgreSQL deployment.
  - Migration test applies the real SQL to a minimal disposable pre-migration fixture and reverses the added columns/indexes. It does not prove production database restore or data-recovery readiness.
  - Workspace isolation coverage currently proves the admin authorization boundary, not every workspace-scoped resource, export, analytics, file or API-key path.
  - Audit events are emitted by routes but are not yet proven atomic with every business mutation.
  - Local Mac branch checkout, migration rehearsal and browser/two-user verification remain pending.
- Phase exit decision: **NOT COMPLETE**. Do not start Phase 2 or merge PR #160.


## Phase 1 implementation checkpoint — 2026-12-13

- **Current implementation branch:** `test`
- **Current exact source head:** `27e4c2b19d4d6f5c666beb248bad807798323009`
- **PR:** #160 (`test` → `develop`), open and draft; not merged.
- **Exact-head CI:** run #49080171301 — TypeScript/lint, unit and integration tests, production build, and GitGuardian all **SUCCESS**.
- **Newly verified since the 2026-12-11 checkpoint:**
  - Team leaderboard and workload endpoints require persisted active workspace membership and include active workspace members only.
  - Membership lifecycle state changes use a conditional state claim in one transaction, with seat reservation/release and the user's workspace pointer updated atomically.
  - Real-SQLite lifecycle tests cover suspend, deactivate, role-only updates, reactivate, repeated/concurrent suspend attempts and seat-counter outcomes.
  - Invitation revoke and role-change operations conditionally act only on pending invitations; accepted invitations are not deleted by a concurrent revoke.
  - Expired-invitation cleanup and reservation release use shared transactional helpers; an impossible seat-counter release now fails the transaction rather than silently drifting.
  - Legacy settings invitation creation and organization creation now emit actor-attributed audit events.
- **Phase 1 exit remains NOT MET.** Remaining gates: complete workspace-resource tenant isolation (including all API key, analytics, export, file and other workspace-scoped routes); audit event coverage and atomicity; last-owner/owner-transfer policy; production migration and restore rehearsal; PostgreSQL concurrency evidence; live Stripe/Razorpay webhook verification; and local Mac migration/app/two-user browser verification.
- **Phase 2 remains NOT STARTED.** Provider credential and usage control-plane work must not begin before Phase 1 exits.
- **Next execution step:** local verification on a separate branch tracking `origin/test`; do not merge PR #160, alter `develop`, or pop existing stashes during this pass.


### Phase 1 invitation-flow hardening — 2026-12-13

- Review findings addressed in source on `test`: invitation creation routes now use the existing Resend/SMTP delivery service; recipient bearer links are sent only by email and are not returned by the delivery helper or logged.
- Delivery failure is explicit (`emailSent: false`) while preserving HTTP 201 for a successfully created invitation, because the invitation and seat reservation already exist and can be resent. The resend endpoint returns 502 when the provider reports delivery failure.
- Normalized email comparison (`trim().toLowerCase()`) is centralized and used for recipient matching, existing-member checks, and pending-invitation checks inside the seat-reservation transaction. Legacy mixed-case rows are compared in application code.
- Invitation acceptance maps expected eligibility/token/expiry/recipient errors to 4xx (404/401/403/409/410); unrecognized infrastructure errors remain 500.
- Added tests: `tests/unit/workspace-invitation-email.test.ts`, `tests/unit/invitation-email-normalization.test.ts`, `tests/unit/invite-lifecycle-normalization.test.ts`, and `tests/unit/invitation-http-error.test.ts`.
- New implementation files: `src/lib/workspace-invitation-email.ts`, `src/lib/invitation-http-error.ts`.
- Code checkpoint: `1ddaea628fe3edd2ad7ea4219f0f3829d38e391e`. Exact-head CI run #49144393514 was pending when this ledger entry was prepared; no test or CI pass is claimed here. Re-record the final documentation head and CI result after the run completes.
- No live email was sent in this GitHub session. Provider delivery is automated-test-only until credentials and an explicitly approved recipient are used for a live test.
- Review findings: P1 invitation delivery, P2 normalized duplicate-member check, and P2 acceptance 4xx mapping are implemented in source; do not resolve review threads until exact-head CI confirms the changes.
- Phase 1 exit: **IN PROGRESS / NOT COMPLETE**. All pre-existing blockers remain: full tenant-resource isolation, audit coverage/atomicity, last-owner/owner-transfer policy, operational migration/restore rehearsal, PostgreSQL concurrency, live billing webhooks, and local Mac/two-user browser verification. Do not merge PR #160 or start Phase 2.


### Phase 1 invitation API integration checkpoint — 2026-12-14

- Exact source head: 4b478fcad62885e56189620e123dbf4c61013ae1.
- PR #160 remains open, targets develop, and is not merged.
- Exact-head CI run [#49202154702](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/49202154702) completed successfully on this exact SHA: production build, TypeScript/ESLint, and complete Vitest suite all passed. The test job also passed workspace-seat migration apply/rollback checks and prepared the isolated HTTP integration database.
- Added tests/integration/workspace-invitation-lifecycle.test.ts to exercise invitation creation/delivery contract, bearer-token non-disclosure, provider failure reporting, wrong-recipient rejection, expired/replayed link rejection, expected 4xx conflicts and unexpected 500 behavior. This suite follows repository policy and mocks Prisma/service dependencies; it is not a live-provider or real-DB acceptance test.
- Corrected test fixtures in 4b478fc after the prior CI run exposed missing transaction mocking and an owner-email fixture that correctly triggered the wrong-recipient guard.
- Review findings on recipient delivery, normalized duplicate-member detection, and acceptance error mapping are addressed in source and passed exact-head CI; review threads were resolved after inspection.
- Phase 1 remains IN PROGRESS / NOT COMPLETE. No local Mac verification, two-account browser acceptance, real recipient email delivery, PostgreSQL concurrency test, production migration/restore rehearsal, live Stripe/Razorpay webhook verification, complete workspace-resource isolation audit, or exhaustive audit atomicity proof is claimed. Do not merge PR #160 or start Phase 2.
- Next code-audit focus: complete tenant-resource route inventory and audit-event coverage/atomicity; update this ledger with evidence and exact-head CI after each forward-only change.


## Phase 1 implementation and exact-head audit checkpoint — 2026-12-15

- **Exact implementation branch head:** `test` at `36c2df30357694388996cebaeeef78fd024821e1`.
- **PR:** #160 → `develop`, open and draft.
- **Exact-head CI:** [#49294198020](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/49294198020) — SUCCESS on the exact head. TypeScript + ESLint, complete Vitest unit/integration suite, and production build all passed. The integration job prepared an isolated database and ran the workspace-seat migration apply/rollback fixture; this is not a production restore or PostgreSQL concurrency test.
- **Tenant changes verified on current code head:** dashboard messaging channel aggregates now use the same authenticated lead/workspace scope as the conversation list; analytics benchmark explicit workspace requests require active persisted membership and implicit org scope derives from active membership; settings dashboard roster/invitations require an active membership and return active same-org members only.
- **Central session authorization:** `getAuthUser()` reads persisted User state and validates active OrgMember membership on every session-authenticated request; workspace role comes from the persisted membership rather than a stale JWT/User role (platform `super_admin` remains global).
- **Resource ownership policy audit:** [PR #161](https://github.com/Hugs-4-Bugs/AQ-OS/pull/161) is a draft documentation-only PR from `feat/phase1-tenant-audit-hardening` to `test`. It records ownership semantics, route inventory limitations, known personal-only paths and required tests. It does not close the tenant audit.
- **Confirmed controls from spot inspection:** solo leads require the actual owner; null-org vs null-org never grants sharing; workspace sharing on `/api/leads/[id]` checks active persisted membership; team workload/leaderboard only include active members; audit export is platform-super-admin/MFA guarded.
- **Still not proven / unresolved:** every route/service/resource in the 594-route API tree; 228 path-name candidates require classification (not all are tenant-scoped); owner-transfer/last-owner policy; complete audit-event coverage and atomicity; multi-process sequence integrity; PostgreSQL concurrency; production migration/backfill/restore; live payment webhooks; real invitation email; two-account browser acceptance.
- **Audit reliability finding:** current audit-chain writes use the global Prisma client and a process-local serialization queue; persistence errors are swallowed/best-effort in the helper, and `AuditLog.sequence` has an index but no database uniqueness guarantee. A real cross-instance design is required; do not patch with only a route-level try/catch or claim an in-process queue proves distributed sequence safety.
- **Historical false positive corrected:** a partial snippet suggested the lead DELETE handler used only an orgId equality test. Re-reading the complete current handler confirmed it calls the active-membership helper. Do not record that as an outstanding defect.
- **Next code priority:** complete the route/service ownership classification and write regression tests for the remaining genuinely tenant-scoped APIs; then address the audit-chain database-level concurrency/failure design and owner succession only against an explicit policy.
- **Phase exit:** **NOT MET**. Do not merge PR #160 to develop or start Phase 2. Local Mac, live credentials/providers, production systems and the local database remain untouched.



## Owner-locked execution rule — 2026-12-26

- Canonical binding rule: [`docs/product/FINAL-EXECUTION-RULE.md`](FINAL-EXECUTION-RULE.md).
- Root `AGENTS.md` now includes Part I §§48–49 requiring the full pre-action read, prohibiting assistant-added scope/interpretation, locking the exact ten-phase sequence, and preserving the exact Phase 1 priority list.
- This rule applies before every AcquisitionOS action and before any project-file change, including a one-character edit.
- Phase order remains: #150 → #151 → #152 → #153 → #154 → #155 → #156 → #157 → #158 → #159. No next phase starts until the current phase meets all issue acceptance criteria and exact-head required CI is green.
- Phase 1 priority order is exactly:
  1. P0 — Complete tenant/resource authorization audit.
  2. P0 — Transactional audit logging and cross-instance consistency.
  3. P0 — Owner transfer and last-owner protection.
  4. P0 — PostgreSQL migration, concurrency and restore evidence.
  5. P0 — Two-account browser and real invitation acceptance.
  6. P1 — Live payment webhook reconciliation.
  7. P1 — Final independent code review and acceptance.
- The 228 route candidates remain an audit workload, not confirmed vulnerabilities.
- Phase 1 remains **IN PROGRESS / NOT COMPLETE**; Phase 2–10 remain **NOT STARTED**. This governance update does not close a phase or authorize a merge.
- Required pre-action reads: complete `AGENTS.md`, this rule, this ledger, master requirements, traceability, current-state and codebase manifests, current phase issue, and current PR/CI state.
- No assistant-generated product scope or alternative interpretation is authorized. Stop and ask the owner if a source requirement is missing, ambiguous, or conflicting.

## Product-readiness defect fixes on test — 2026-12-31 (third session, base 3fce2c3bc)

Owner-reported product-readiness defects fixed on `test` (parity-verified fresh clone; full record in REQUIREMENTS-TRACEABILITY.md top entry and ACQUISITIONOS_CURRENT_STATE.md top entry):

- Migration chain repair (fresh-DB deploy blocker) — verified: fresh 26/26, runtime smoke, existing-DB safety on a backup copy. No live DB touched.
- Payments no-dead-checkout + admin Gateway Setup diagnostics.
- Auth email dev-capture transport (authentication testable without real emails).
- Apollo as primary discovery source via the official API.
- Full-application feature inventory (docs/product/FEATURE-INVENTORY.md).
- Local verification: tsc 0 / ESLint 0 errors / full suite 5,368 passed, 19 failed (documented environment-dependent set), 6 skipped — zero regressions.

This is Phase-independent defect repair on the test branch. Phase position unchanged: Phase 1 #150 IN PROGRESS — NOT ACCEPTED; Phase 2 #151 owner-authorized early start; Phases 3–10 NOT STARTED. No merge, release or issue closure is claimed.

## Global discovery ecosystem + MillionVerifier delivery on test — 2026-12-31 (fourth session)

Phase-independent implementation on `test` at `8262b2546` (parity-verified from `768e0a2b0`), in the governance-permitted scope of the blocked Phase 3 preparation plus the NEW-01/NEW-02 expansion tasks (#262/#190/#191/#223/#224; Discover-side groundwork for #207/#219):

- Six new official-API source adapters (GLEIF, SEC EDGAR, UK Companies House, Wikidata, OpenStreetMap/Overpass, Hunter-email-finding) + capability/pricing/attribution-labelled registry with paid-plan sources documented but not selectable; fan-out now 11 sources, Apollo still FIRST, pre-existing order preserved (invariant-tested). Catalogue: docs/integrations/DISCOVERY-SOURCE-CATALOGUE.md.
- Apollo completed: people search + organization enrichment + credit-free key validation + usage accounting + provider-record-id provenance; email honesty preserved (search hints only, never fabricated addresses).
- MillionVerifier: live-contract result-mapping fix (old code misclassified catch_all as invalid) + full bulk pipeline (upload → poll → idempotent reconcile) with per-status counts, partial-failure recording, insufficient-credit handling and tenant-safe routes.
- Additive migration `20261231220000` (ProviderUsageEvent, EmailVerificationBulkJob, Lead.providerRecordId, AiUsageEvent casing completion) — fresh-DB deploy 27/27 + zero drift verified on an isolated database.
- Local verification: tsc 0 / ESLint 0 / 90 new mocked tests green / full suite 5,475 passed vs 2 environment-caused failures (1 documented auth flake + 1 sandbox-path guard; both pass on CI conditions). Exact-head CI run 53021492242 on `8262b2546` is the acceptance authority.
- Phase position unchanged: Phase 1 #150 IN PROGRESS — NOT ACCEPTED; Phase 2 #151 owner-authorized early start; Phases 3-10 NOT STARTED. No merge, release, phase transition or issue closure is claimed. Issue updates remain blocked by the PAT's missing Issues-write scope (403-verified again; prepared payloads at scripts/update_issues_20261231.py outside the repo).

### Runtime verification addendum (2027-01-01, same session)

The application was RUN against the reconciled `db/custom.db` and demonstrably read, wrote and retrieved: the long-running application server (started ~30 minutes BEFORE the reconcile, from the authoritative workspace with `DATABASE_URL=file:/home/z/my-project/db/custom.db`) executed — AFTER the reconcile — a DB-read (unknown-email signin → honest "Invalid email or password"), a DB-write (`POST /api/auth/signup` → new User row persisted to the file, 43→44 users), and a DB-retrieval of that row (correct-password signin → accurate "Please verify your email first" state). The server surviving the live additive schema reconciliation and continuing to read/write the same file is the strongest same-database continuity proof available without restarting the environment's preview server. The verification test user was then removed (users back to exactly 43, integrity ok, 178 tables, 29/29 migrations). Full two-account browser acceptance remains OPEN (documented, not claimed). OTP/magic-link delivery correctness is covered by the 111-test auth+email suites via the dev-capture transport; REAL Gmail SMTP delivery remains blocked on owner SMTP credentials.
