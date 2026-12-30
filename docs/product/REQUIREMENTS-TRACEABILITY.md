## NEW-02 email verification + NEW-03 social draft library — 2026-12-30

- **NEW-02 requirement-to-test map:** syntax/MX/provider classification + persistence/freshness → `tests/unit/email-verification.test.ts` (26: syntax taxonomy, no-MX vs DNS-outage, bounded timeout, provider verdicts + safe failure, cache/freshness/force, persistence resilience); pre-send eligibility gate → `tests/unit/pre-send-eligibility.test.ts` (17: syntax hard-block, invalid blocks while risky/catch_all/unknown warn, personal + workspace suppression with tenant isolation, legacy unsubscribe/hard-bounce, duplicate window + skip). Boundary wiring verified through the existing documented-contract suite (`idempotency-retry-duplication` green — at-least-once dispatch contract preserved).
- **Owner decisions recorded:** (1) verified-only sending policy (blocking on `unknown` when no provider is configured) is NOT defaulted — only `invalid` blocks; (2) duplicate-recipient prevention is implemented/tested but NOT enabled on the at-least-once dispatch route; both await explicit owner approval.
- **NEW-03 requirement-to-test map:** platform limits + lifecycle + approval boundary + revision history + tenant isolation → `tests/unit/social-drafts.test.ts` (16). UI: `SocialDraftsTab` (new dashboard tab) with the honest draft-only disclosure. No publishing path exists by design.
- **Migrations:** `20261230130000_email_verification_foundation`, `20261230140000_social_draft_library` — additive; constraints + rollback verified (python-sqlite3 replica of the repo convention).
- **Local verification:** tsc/lint clean; full suite 3949/19/6 (19 = the documented environment-dependent set; zero regressions). Exact-head CI recorded on issues #208/#209 children after the run.
- Phase status unchanged (Phase 1 #150 IN PROGRESS — NOT ACCEPTED; Phase 2 #151 owner-authorized early start; Phases 3-10 NOT STARTED).

## CI repair slice — NEW-01 test-boundary fixes — 2026-12-30

- **Work package:** NEW-01 CI defects on `35ebd406` (failed run 52723835617: Vitest + TypeScript). Test-side fixes only.
- **Requirement-to-test map:** one-argument route-handler call contract → corrected call sites in `tests/e2e/{ai,lead,payment,signup,workflow}-flow.test.ts` (31 TS2554 sites); canonical stage/board typing → `tests/unit/pipeline-board-grouping.test.ts`; real `LeadContext`/`PipelineResearch` fixture contract → `tests/unit/prospect-strategy-step.test.ts`; real `EmailReplyData` contract → `tests/unit/reply-handler-canonical-write.test.ts`; hermetic Z-AI provider boundary (gateway pre-flight + SDK) → `tests/e2e/ai-flow.test.ts`, `tests/load/ai-load.test.ts`.
- **Root cause of the CI-only ai-flow failure:** `callZAI()` pre-flight reads host `.z-ai-config` files; CI runners have none → `CONFIGURATION_ERROR` → analysis fails + refunds → `expected 50 to be 45`. Local sandboxes with `/etc/.z-ai-config` masked it. Fixed by mocking the gateway status per the established `provider-routing.test.ts` convention — no secret material, no weakened assertions.
- **Verification:** tsc 0 errors; lint 0 errors; full suite 3890/19/6 with zero failures in the new suites; the 19 failures re-evaluated one by one: 18 auth-api HTTP tests pass with the CI dev server (verified locally against `next dev`), 1 is the sandbox-path SAFETY guard (passes on CI runners). Exact-head CI on the pushed SHA recorded on issues #207/#219-#222.
- Phase status unchanged (Phase 1 #150 IN PROGRESS — NOT ACCEPTED; Phase 2 #151 owner-authorized early start; Phases 3-10 NOT STARTED).

## NEW-01 completion slice — 2026-12-30

- **Work package:** expansion NEW-01 (milestone #31; parent #207; children #219-#222). Completes the remaining gaps from the first slice (3ba56ed): board display safety, legacy vocabulary policy, strategy wiring, analyze-website honesty, meeting-tree consolidation, stub completion, plus a billing-integrity refund fix.
- **Requirement-to-test map:** board display safety (no stage invisible; `interested` union coverage) → `tests/unit/pipeline-board-grouping.test.ts`; vocabulary policy classification + PATCH/executor/reply-handler write-boundary unification → `tests/unit/stage-value-policy.test.ts`, `lead-patch-stage-canonicalization.test.ts`, `reply-handler-canonical-write.test.ts`, `workflow-move-stage-validation.test.ts`; STEP 3b strategy (engine + wiring) → `tests/unit/prospect-strategy-step.test.ts` + `tests/e2e/twelve-stage-lifecycle.test.ts` (honest insufficient-data path); analyze-website measured honesty → `tests/unit/analyze-website-honesty.test.ts`; meeting completion unification + single reminder notification → `tests/unit/meeting-tree-consolidation.test.ts`; analysis-refund billing integrity → `tests/e2e/ai-flow.test.ts`; flow stubs → `tests/e2e/{signup,lead,workflow,ai,payment,onboarding}-flow.test.ts`; load stubs → `tests/load/{ai,queue,websocket,analytics}-load.test.ts`.
- **§2.1 decision record (owner pending):** recommend adding a DEDICATED persistent "Meeting" column to the pipeline board (canonical stages meeting_scheduled/meeting_completed sit between `interested` and `negotiation`; scheduled vs completed distinguished by card badge; existing leads at those stages are visible TODAY via the derived-column display-safety rule, so nothing disappears while the decision is pending). NOT implemented — requires explicit product-owner approval; the fallback is in place either way.
- **§2.2 decision record (owner pending):** the ambiguous legacy values (`replied_positive`, `replied_negative`, `replied_neutral`, `awaiting_reply`, `discussion`, `proposal_pending`, `qualified`, `enriched`, `outreach_ready`, `no_contact`, `outreach_sent`) each require an explicit owner mapping decision (candidate mappings documented per value in `STAGE_VALUE_POLICY`); until decided they remain rejected at validated write boundaries, preserved read-side, and VISIBLE via derived columns. The four unambiguous aliases (proposal→proposal_sent, meeting_booked→meeting_scheduled, won→closed_won, lost→closed_lost) are already normalized at every write boundary.
- **Verification:** touched-area regression 35 files / 291 tests green locally; exact-head CI is the authoritative full-suite/tsc/lint/build gate. Remaining for NEW-01 acceptance: owner decisions (§2.1, §2.2), exact-head CI green on this commit, independent review, issue evidence sync.
- Phase 1 / #150 remains **IN PROGRESS — NOT ACCEPTED**; Phase 2 / #151 **IN PROGRESS — OWNER-AUTHORIZED EARLY START**; Phases 3-10 **NOT STARTED**. No consent, rate-limit, credit, entitlement, approval or tenant-isolation control was removed or weakened (the refund fix RESTORES the documented billing contract).

## NEW-01 / EXP-01 — core 12-stage workflow integrity slice — 2026-12-30

- **Work package:** expansion NEW-01 (milestone #31; parent #207; children #219 Discover/Research/Gaps/Opportunity, #220 Score/Personalize/Outreach, #221 Reply/Meeting/Pipeline/Proposal/Close, #222 Cross-State/E2E). Full stage-to-file/function/route/test map produced before any change; only verified gaps fixed.
- **Implemented:** canonical `Lead.stage` vocabulary (`src/lib/lead-stage-vocabulary.ts`) enforced at the write boundaries — `pipeline-service.moveLeadToStage` (rejects unknown, normalizes unambiguous aliases, idempotent no-op kept), deals-create route (canonical `proposal_sent` write + canonical pre-proposal gate incl. the post-meeting stages it previously skipped), `autonomous-outreach-engine` (canonical `meeting_scheduled` trigger target; forward-only semantics kept). UI display-safety only: label/color maps cover canonical values; board groups canonical values onto existing columns via the same unambiguous aliases; column set unchanged. Notification contract: `ai_analysis_complete` added (audit of every createNotification* call site found exactly this one further established type missing).
- **Requirement-to-test map:** vocabulary contract → `tests/unit/lead-stage-vocabulary.test.ts` (6); move-stage validation/normalization/idempotency → `tests/unit/move-stage-canonicalization.test.ts` (8); canonical proposal advance + foreign-tenant denial + no-downgrade → `tests/unit/deal-proposal-stage-canonicalization.test.ts` (9); engine trigger targets → `tests/unit/autonomous-engine-stage-targets.test.ts` (4); full 12-stage lifecycle with cross-stage invariants (identity, canonical sequence, event history, idempotent retries, draft-only outreach, cross-tenant denial) → `tests/e2e/twelve-stage-lifecycle.test.ts` (11). Notification type contract → `tests/unit/notification-service.test.ts` extended.
- **Verification (local, this environment):** focused+related 97/97; full suite 3,940 passed / 19 failed / 6 skipped (identical 19 pre-existing environment-dependent failures as the recorded baseline 3,898/19/6; zero new failures); `tsc --noEmit` clean; ESLint clean on changed files; production build OOM-killed by the sandbox memory limit (documented precedent) — exact-head CI runs the build job.
- **Verified already present (no rework, evidence in the stage map):** single-Lead identity across all stages; discovery source tracking and verification status; research `dataSources` provenance; evidence-required gaps; explainable 4-dimension scoring; draft-only outreach (no external side effect); reply classification with buying-signal write-back; meeting CRM stage sync; deal transitions with audit + activity; all consent/approval/credit/quota/entitlement controls intact.
- **Remaining gaps (owner decisions or later packages):** meeting stages absent from the board/pipeline column set; ambiguous legacy stage values need an owner vocabulary decision; `runStepStrategy` opportunity report unwired; `analyze-website` route returns unfetched LLM inference; duplicated `meeting/` vs `meetings/` trees diverge; pre-existing empty e2e stub suites.
- Phase 1 / #150 remains **IN PROGRESS — NOT ACCEPTED**; Phase 2 / #151 remains **IN PROGRESS — OWNER-AUTHORIZED EARLY START**; Phases 3–10 remain **NOT STARTED**. No consent, rate-limit, credit, entitlement, approval or tenant-isolation control was removed or weakened.

## Latest Phase 2 provider-call audit — `test` @ 68701e64b1ed0a37ddb6a808da271d5675dbc467

- Source/test head CI [#52329217480](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52329217480): **SUCCESS** (Vitest, TypeScript/ESLint, production build).
- Prior documentation head `68701e64b1ed0a37ddb6a808da271d5675dbc467` CI [#52331445491](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52331445491): **SUCCESS** (all 3 jobs).
- Path-filtered static scan covered 209 AI-related API route candidates and 190 AI/service/library candidates. It identified **at least 42 direct chat-completion callsites outside the canonical provider adapter across 23 files**: 29 in 12 library files and 13 in 11 API-route files. The full file/count list is recorded in the current-state checkpoint and Phase Execution Ledger.
- The canonical `src/lib/ai/ai-provider.ts` Z-AI completion adapter is expected and is not included in the bypass count. Separate `web_search` / `page_reader` SDK calls are also not included in the chat-completion count, but still use platform tooling.
- Explicit-provider BYOK resolution at `executeAICompletion` is implemented/tested for selected non-Z-AI providers. Inactive/invalid/corrupt saved rows fail closed; tests prove platform-key precedence and concurrent two-user isolation.
- **Universal BYOK routing remains incomplete:** provider-omitted calls retain a legacy fallback chain beginning with Z-AI, while the listed direct completions bypass central routing.
- The product still lacks owner-approved default-provider selection for multiple connected BYOK providers and explicit opt-in/eligible-plan rules for platform-managed spend. Do not guess or silently charge platform funds.
- Existing credits, entitlement checks and execution limits remain in place; they are safeguards, not removable test friction. Current spend alerts are not hard pre-call cost ceilings.
- Phase 1 / #150 remains **IN PROGRESS / NOT ACCEPTED**. Phase 2 / #151 remains **IN PROGRESS — OWNER-AUTHORIZED EARLY START**. Phase 3–10 remain **NOT STARTED**. PR #160 remains open and unmerged.
- No live provider call, local verification, production data/secret access, merge or deployment occurred.

The earlier provider-call audit below is a historical narrower scan; use this count and file inventory as the current known lower bound.

## Latest Phase 2 evidence — test @ 60fdbbba17a66baa663c5fd5de302318434029f6 — 2026-12-28

- Exact-head CI [#52329217480](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52329217480) **SUCCESS**: full Vitest unit/integration suite, TypeScript/ESLint and production build.
- Explicit-provider execution now resolves user BYOK at the central `executeAICompletion` boundary; inactive/invalid/corrupt saved rows fail closed. Tests prove platform-env precedence, fail-closed inactive credentials and concurrent two-user credential isolation.
- Z-AI is a platform SDK gateway, not a per-user BYOK provider; user-supplied Z-AI credentials/preferences are rejected.
- **Not complete:** 10 direct `zai.chat.completions.create()` callsites remain across `autonomous-outreach-engine.ts`, `autonomous-outreach.ts`, `lead-discovery-service.ts`, `lead-enrichment-service.ts` and `reply-intelligence.ts`. In addition, provider-omitted `executeAICompletion` calls retain a legacy fallback chain that tries Z-AI first. These may bypass saved BYOK selection and have not been converted because the owner has not set the default-provider policy or platform-spend opt-in/entitlement rule.
- Credential workspace-sharing policy, dedicated encryption-key rotation/migration, actual provider/model/token usage ledger, verified prices, pre-call spend ceilings, provider-specific quotas, additional orchestration/agent concurrency proof and independent review remain open.
- Phase 1 / #150 remains **IN PROGRESS / NOT ACCEPTED**. Phase 2 / #151 remains **IN PROGRESS — OWNER-AUTHORIZED EARLY START**. Phase 3–10 remain **NOT STARTED**. PR #160 is open/unmerged.
- No live paid-provider call, real validation, production secret/data access, local Mac run, browser acceptance, merge or deployment occurred.

The older matrix/checkpoints below are historical snapshots and must not be read as a newer status than this section.

- Owner delivery-priority clarification (2026-12-28): satisfy approved client/user requirements securely at current scale; avoid speculative scaling/perfectionism without demonstrated need. No security, privacy, data-integrity, testing or acceptance criterion is waived.

## 2026-12-27 — Phase 1 current-scale owner amendment and security verification

- Owner amendment is recorded in `docs/product/FINAL-EXECUTION-RULE.md` §8 and `AGENTS.md` §50. PostgreSQL-specific migration/concurrency, cross-process audit sequencing and horizontal-scale/load evidence are marked **DEFERRED BY OWNER — SCALE READINESS**. Functional single-instance transaction integrity, supported-database data preservation, tenant/resource authorization, invitations, two-account acceptance, sandbox/test-mode payment verification where available, exact-head CI and independent review remain in scope.
- `src/lib/ai/lead-analysis-engine.ts::analyzeLead`: owner-only `resolveLeadForExecution(userId, leadId)` now executes before `db.leadAnalysis.findUnique({ where: { leadId } })`. A fresh cache can no longer return before authorization.
- Regression test: `tests/unit/lead-analysis-tenant-isolation.test.ts` covers foreign-tenant denial before cached analysis lookup and confirms authorized-owner cache-hit behavior.
- Exact code head: `c4019895af3a82f7bc0e4a27066a8394fdb372d7`; exact-head CI [#52149138883](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52149138883) **SUCCESS** — full Unit/integration tests, TypeScript/ESLint and production build.
- `GET /api/ai/analysis/[leadId]` already checks `canUserAccessLead` before calling the lookup helper. `POST /api/meetings/[id]/prep` checks meeting ownership and linked lead/deal access before invoking the meeting assistant. These routes are not recorded as confirmed defects.
- Remaining Phase 1 findings/decisions: lead-export role and owner-vs-workspace policy unresolved; owner-transfer/succession policy unresolved; complete 594-route/resource/caller inventory remains partial; single-instance transaction-aware audit call-site coverage remains to be completed; authenticated two-account browser/invitation acceptance and existing-local-checkout verification remain unverified; sandbox/test-mode payment verification depends on authorized credentials; fresh independent review of the current PR head is pending.
- No local checkout, local database, live email, payment, production system, merge or deployment was accessed or changed. Phase 1 remains **IN PROGRESS / NOT COMPLETE**; Phase 2 remains **NOT STARTED**.

---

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

# AcquisitionOS — Requirements Traceability

**Audit date:** 2026-12-13  
**Historical audit baseline:** develop @ 686db3304169d5b727ebd12de3c15087caf3872a  
**Current implementation baseline:** test created from develop @ f76726d76528b5dda0e238c78be7c160a4aee679  
**Purpose:** link product intent to source anchors, tests, issues/PRs and honest verification states.

## Status semantics

- **Source present:** a relevant module or route exists; integration is not implied.
- **Integrated:** the expected application call path is identified.
- **Tested:** named automated tests pass for the stated commit.
- **Live verified:** a real configured provider/browser/system interaction passed.
- **Planned:** approved or documented future requirement without verified current implementation.
- **Needs reconciliation:** source/docs/branches disagree or the current baseline was not fully audited.

| ID | Requirement | Source / evidence anchors | Test / tracking evidence | Status at audit |
|---|---|---|---|---|
| PROD-01 | End-to-end prospect-to-client acquisition lifecycle | README.md; docs/01-overview/PRODUCT-OVERVIEW.md; docs/product/PRODUCT-VISION.md | Feature-specific tests and E2E flows required per stage | Source present across modules; full journey requires flow verification |
| PROD-02 | Lead discovery, research, enrichment, dedup and website gap analysis | src/lib/lead-discovery-service.ts; src/lib/ai/lead-analysis-engine.ts; discovery/lead API routes | Existing discovery/research test suites; inspect exact current run before release claim | Source present; operational source/provider config varies |
| PROD-03 | Personal User Context separate from Business Profiles | AGENTS.md §§11,13; src/lib/personal-context.ts is recorded in old checkpoint | personal-context tests listed in historical state manifest; re-run on current HEAD | Protected requirement; current integration needs full regression verification |
| PROD-04 | Discover page context/campaign selector and no-override behavior | AGENTS.md §12; discover and discovery API paths | tests/integration/discovery-context.test.ts named in historical state record | Protected requirement; verify on current HEAD |
| PROD-05 | Business Profiles with ownership and profile-aware use | AGENTS.md §13; src/app/api/business-profiles/* and profile settings paths in current tree | tests/integration/business-profiles.test.ts in historical checkpoint | Source paths exist; exact behavior needs current integration verification |
| PROD-06 | Pro and Elite AI workflow creation via workflow_access | AGENTS.md §§14–15; src/lib/entitlement-service.ts; workflow generation route | tests/integration/workflow-ai-generate-entitlement.test.ts | Requirement and code anchor documented; verify current entitlement matrix |
| PROD-07 | Autonomous workflow scheduling, approval and checkpoint behavior | workflow engine/executor/triggers and workflow API routes | tests/unit/workflow-schedule-timezone.test.ts in historical checkpoint | Source present; scheduler/provider operation requires environment verification |
| PROD-08 | Draft-first outreach and explicit autonomous permission | docs/product/PRODUCT-VISION.md; outreach/sequence routes and services | send/draft/approval tests required; no live sends in tests | Policy requirement; channel-specific readiness varies |
| PROD-09 | Reply intelligence, meetings and calendar orchestration | src/lib/reply-intelligence-service.ts; src/lib/reply-intelligence.ts, meeting assistant and calendar/meeting routes | provider OAuth and calendar browser test required | Source present; external configuration and adapter completion vary |
| PROD-10 | Credit ledger idempotency and transparent costs | src/lib/credit-service.ts; src/lib/ai/credit-enforcement.ts; pricing strategy | credit service regression tests; tests should use isolated DB/mocks | Core requirement; exact release status must follow current CI |
| PROD-11 | Notification preferences, multi-channel delivery and realtime updates | /api/notifications/*; notification-engine.ts; /api/events/*; /api/ws; SSE manager | Channel delivery, retry, ownership and duplicate-event tests | Source present; Telegram/WhatsApp/Web Push and realtime delivery are configuration-dependent |
| PROD-12 | Competitor intelligence, dashboards and scheduled/on-demand reports | /api/competitors/*; competitor-intelligence-service.ts; /api/analytics/*; /api/reports/*; dashboard widget routes | Snapshot freshness, metric attribution, report ACL and schedule tests | Source present in feature catalog; validate exact metrics, provider configs and user-facing call paths |
| PROD-13 | Subscription/payment lifecycle, invoices, dunning and refunds | /api/payments/*; Stripe/Razorpay services and webhooks; Subscription/CreditsLedger/Invoice models | Signed webhook, idempotency, reconciliation, refund and invoice tests | Feature catalog marks core paths partial where provider secrets/webhook URLs are missing; live payment verification not performed |
| PROD-14 | Organization/team management and scoped API key administration | /api/settings/org/*; /api/team/*; /api/settings/api-keys/*; workspace access/seat services | Exact-head CI #48722540627 passed active-membership, transactional-admin, seat-reservation, owner-protection and invitation-role tests; real SQLite cross-workspace admin denial covered | Phase 1 source and current tests verified on test head `563cc2d`; complete workspace-resource audit and local two-user verification remain pending |
| PROD-15 | Feedback, crash reports, admin triage and comments | /api/feedback/*; /api/admin/feedback/*; CrashReport and FeedbackComment models | Upload sanitization, access control and PII-safe logging tests | Source present; operational moderation configuration requires verification |
| PROD-16 | Messaging hub, delivery tracking and DLQ | /api/messaging/*; MessageBroadcast/MessageDelivery/DeliveryDeadLetter models | Duplicate-send, retry, DLQ replay and channel policy tests | Source present; channels are connector/credential dependent |
| DATA-02 | Consent, export, delete, DPA and retention toolkit | /api/gdpr/*; GdprRequest; DataExport | Cross-domain deletion/export coverage including RAG, memory and backup policy | Feature catalog documents these endpoints; legal compliance and end-to-end deletion proof still require audit |
| PLAT-01 | Backups, health, telemetry, optional Redis and i18n | /api/admin/backup; /api/health/*; src/lib/observability; redis-pubsub-service.ts; next-intl | Restore drills, dependency health tests, multi-instance and locale coverage | Backups/health source present; telemetry collector/Sentry/Redis depend on configuration; i18n remains planned |
| AI-01 | Provider-neutral adapters, model catalog and model discovery | src/lib/ai/ai-provider.ts; model-catalog.ts; model-discovery.ts | provider routing/validation tests | Source present; full provider matrix needs review |
| AI-02 | Secure BYOK and request-scoped user credentials | src/lib/ai/user-ai-provider-service.ts; src/lib/ai/ai-provider.ts; PR #140 | PR #140 exact-head CI run 48278339147 passed; PR #140 merged at 684339e3d60d4f05b03143f2b8d5d9ce1c60eeae | Implemented on develop; live provider execution and authenticated multi-user browser checks remain pending |
| AI-03 | Multi-model single/sequential/parallel/fallback orchestration | src/lib/ai/orchestrator.ts; agent-orchestrator.ts; model invocation | orchestration tests; live concurrency not yet proven | Source present; live provider concurrency pending |
| AI-04 | Dependency-based multi-agent graph execution and synthesis | src/lib/ai/agent-runtime.ts; synthesis.ts; src/app/api/agents/[id]/run/route.ts | graph unit/route tests and live test harness (tests/live/local-ai-live.test.ts) merged with PR #140 | Authenticated bounded graph API is on develop; live graph execution and synthesis remain pending |
| AI-05 | Evidence-first output and disagreement handling | src/lib/ai/evidence.ts; src/lib/ai/synthesis.ts | evidence extraction/merge/disagreement tests | Source present; calibrated quality requires evaluation |
| AI-06 | RAG ingestion, contextual retrieval and vector search | /api/ai/rag/*; /api/ai/vector-search | ingestion/retrieval/ACL tests | Source present; supported formats and tenant isolation require per-path verification |
| AI-07 | Registered tools, permission checks and approval flow | src/lib/ai/agent-tools/*; src/lib/ai/agent-authz.ts; agent runtime | agent tools/authz/runtime tests | Source present; check each sensitive tool path |
| AI-08 | Predictive analytics and anomaly detection | src/lib/predictive-analytics-engine.ts; src/lib/anomaly-detection-engine.ts | Compare forecasts with actualized outcomes; threshold/anomaly regression tests | Source files present; verify whether each metric is heuristic, statistical or model-based before advertising predictive accuracy |
| MEM-01 | Scoped agent memory with provenance | src/lib/ai/agent-memory-service.ts; AgentMemory model | agent memory tests; cross-user isolation tests | Durable service source exists; policy/read/update scope review remains |
| MEM-02 | General lead/org/session memory | src/lib/ai/memory-service.ts | memory service tests | Process-local Map cache; not equivalent to durable cross-instance memory |
| MEM-03 | Bounded prompt/context/tool/log payloads | PR #146 and issue #141 | PR #146 exact-head CI run 48471192179 passed on 40c5ea5659576f52ec328fb6a0ff1d53fa6f908e | Merged into develop via PR #146 at 96719caff4659074d84fd5eaa6feb7a7313c2b35; representative load test pending |
| MEM-04 | User context, profiles, conversation memory and RAG remain distinct | AGENTS.md §§11–13; memory/context services; RAG routes | Cross-context ownership and non-leakage tests required | Required architecture; reconciliation ongoing |
| KG-01 | Developer code knowledge graph via Graphify | skills/graphify/*; scripts/reinstall-graphify.sh; graphify-out/* | graph report source SHA b1eb92e0 vs current develop 96719caff4659074d84fd5eaa6feb7a7313c2b35 | Graphify assets present; committed graph is stale; freshness script rejects dirty worktrees |
| KG-02 | Safe Graphify indexing and current graph freshness | .graphifyignore; Graphify skill | local version/CLI/freshness check required | Secret exclusions need hardening; current local CLI unverified |
| API-01 | Public API, versioning and customer webhooks | /api-docs; workflow webhook routes; docs/product/FEATURE-ROADMAP.md | issue #128 and feature roadmap items | API surface exists; versioned customer events/subscriptions remain planned |
| OPS-01 | Observability, safe logs and memory/load bounds | src/lib/observability/*; src/lib/logger.ts; PR #146; issue #141 | PR #146 exact-head CI passed; representative load measurements outstanding | Merged in PR #146; do not claim the reported production symptom resolved before representative load measurement |
| DATA-01 | Export/import, portability and retention | docs/01-overview/FEATURE-LIST.md; issue #126 | issue #126 open | Planned/incomplete pending coverage proof |
| INT-01 | LinkedIn/Instagram and full WhatsApp outreach | README.md; feature list; integration routes | connector-specific tests and approved external setup | Connector status varies; README treats LinkedIn/Instagram outreach as roadmap, WhatsApp notifications-only in parts |
| FUT-01 | Proposals, e-sign, invoicing and client lifecycle extension | docs/product/FEATURE-ROADMAP.md | no complete end-to-end acceptance flow recorded here | Future roadmap |
| FUT-02 | Vertical templates, marketplace and anonymized benchmarks | docs/product/FEATURE-ROADMAP.md | privacy/corpus/unit-economics review required | Future roadmap / exploratory |
| FUT-03 | PostgreSQL migration, durable queue, multi-region and SDKs | docs/product/FEATURE-ROADMAP.md; issue #73 | issue #73 open; production schema parity blocked | Planned; do not execute migration without approved plan |

## Active GitHub work relevant to this map

- [Issue #139 — P0 AI verification](https://github.com/Hugs-4-Bugs/AQ-OS/issues/139)
- [PR #140 — request-scoped credentials and agent graph execution](https://github.com/Hugs-4-Bugs/AQ-OS/pull/140) — merged into develop at 684339e3; exact-head CI passed; live E/F and signed-in browser G remain pending.
- [Issue #141 — memory/log volume and execution telemetry](https://github.com/Hugs-4-Bugs/AQ-OS/issues/141)
- [PR #143 — agent memory/log bounds](https://github.com/Hugs-4-Bugs/AQ-OS/pull/143) — closed as superseded; its changes were ported forward and merged through [PR #146](https://github.com/Hugs-4-Bugs/AQ-OS/pull/146).
- [PR #145 — canonical product and AI requirements](https://github.com/Hugs-4-Bugs/AQ-OS/pull/145) — merged at 017e7d45; exact-head CI passed.
- [PR #146 — observability changes rebased onto current develop](https://github.com/Hugs-4-Bugs/AQ-OS/pull/146) — merged into develop at 96719caff4659074d84fd5eaa6feb7a7313c2b35; load test pending.
- [PR #147 — post-merge verification and traceability refresh](https://github.com/Hugs-4-Bugs/AQ-OS/pull/147) — merged at 686db3304169d5b727ebd12de3c15087caf3872a; exact-head CI passed (3,668 passed, 6 skipped).

Update this table whenever implementation/PR status changes. Do not mark PR-only changes as merged until develop contains the merge commit.


## Platform hardening implementation addendum — 2026-12-10

| ID | Requirement | Source / evidence anchors | Test / tracking evidence | Status on test |
|---|---|---|---|---|
| PH1-01 | Workspace seat allowance and atomic reservation | `prisma/schema.prisma`; migration SQL; `src/lib/workspace-seat-service.ts`; invite and reactivation routes | CI #48722540627: migration fixture apply/backfill/rollback and real SQLite concurrent-final-seat/stale-cap tests passed | Implemented and CI-verified on `563cc2d`; production migration rehearsal/restore and PostgreSQL concurrency remain pending |
| PH1-02 | Membership lifecycle and seat release | OrgMember.status; `src/app/api/team/[id]/route.ts`; invite expiry/revoke/accept paths | CI #48722540627 passed transactional admin guard and owner/self-management invariants; lifecycle source paths compile and full suite passes | Partially verified; exhaustive status-transition, seat-counter and concurrent accept/deactivate matrix still pending |
| PH1-03 | Workspace scoping and atomic user-to-workspace claim | organization creation and invitation acceptance routes; conditional User.orgId updates; `workspace-access-guard.ts` | CI #48722540627 real SQLite test proves Workspace B admin cannot authorize Workspace A | Admin authorization boundary verified; full tenant-resource isolation and concurrent invitation-acceptance matrix remain pending |
| PH1-04 | Invitation bearer-token confidentiality | `src/lib/workspace-invitation-presenter.ts`; team/settings invite create, accept and role-change routes | CI #48722540627 passed safe invitation projection and legacy owner-role rejection tests | General API responses no longer expose bearer tokens on reviewed routes; full external recipient-delivery/browser review remains pending |


| PH1-05 | Transactional admin authorization and immutable owner protection | `src/lib/workspace-access-guard.ts`; `src/app/api/team/[id]/route.ts`; invite lifecycle routes | CI #48722540627 passed active owner/admin, simulated concurrent demotion, owner-protection and self-management tests | Implemented and CI-verified; production concurrency behavior and complete mutation-route review remain pending |
| PH1-06 | Owner-plan seat-cap reconciliation and actor-attributed audit events | `src/lib/workspace-seat-service.ts`; `src/lib/subscription-service.ts`; Stripe/Razorpay webhook routes; team/invite routes | CI #48722540627 passed seat-cap sync tests and full suite | Implemented and CI-verified; grandfathering policy is documented; audit atomicity/completeness and live billing webhooks remain pending |

Phase 1 is **in progress**, not complete. Exact source head `27e4c2b19d4d6f5c666beb248bad807798323009` passed exact-head CI run #49080171301 (TypeScript/lint, unit/integration, production build and GitGuardian). Additional active-membership dashboard guards, transactional membership transition tests, reservation release invariants and expired-invitation race fixes are now included. Remaining gaps: complete tenant isolation across every workspace resource/API route; exhaustive audit event coverage and atomicity; owner-transfer/last-owner policy; production migration/restore rehearsal; PostgreSQL concurrency; live Stripe/Razorpay behavior; and local Mac/two-user browser verification. Phase 2 remains NOT STARTED.


| PH1-07 | Atomic member status transitions and seat accounting | `src/lib/workspace-membership-service.ts`; `src/lib/workspace-seat-service.ts`; `src/app/api/team/[id]/route.ts` | Real SQLite integration covers suspend/deactivate/reactivate, role-only update, duplicate/concurrent suspend attempt and seat counter; CI #49080171301 passed | Implemented and automated-tested on exact head `27e4c2b`; PostgreSQL and local two-user verification pending |
| PH1-08 | Team dashboard workspace membership isolation | `src/app/api/dashboard/team-leaderboard/route.ts`; `src/app/api/dashboard/team-workload/route.ts` | `tests/unit/workspace-dashboard-authorization.test.ts`; exact-head CI #49080171301 passed | Active membership and active-member filters implemented; broader analytics/resource isolation remains pending |
| PH1-09 | Invitation pending-state concurrency and expired-seat cleanup | `src/lib/workspace-invitation-transaction.ts`; `src/lib/invite-lifecycle-service.ts`; team/settings invitation routes | Real SQLite pending/accepted invitation and reservation tests; exact-head CI #49080171301 passed | Revoke/role-change/expiry paths hardened; full end-to-end recipient/browser and PostgreSQL race verification pending |
| PH1-10 | Real invitation delivery, normalized duplicate prevention, and acceptance error semantics | `src/lib/workspace-invitation-email.ts`; `src/lib/invite-lifecycle-service.ts`; team/settings invite routes; `src/lib/invitation-http-error.ts` | New unit tests cover email dispatch/HTML escaping/provider failure, case/whitespace normalization, transactional duplicate rejection, and expected 4xx vs unknown 500 mapping; exact-head CI pending | Source implemented on `test` head `1ddaea6`; automated verification pending; no live email delivery or local browser verification claimed |


## Phase 1 current evidence delta — 2026-12-15

| Requirement | Exact source / evidence | Status |
|---|---|---|
| Workspace tenant isolation — messaging aggregates | `/api/dashboard/messaging` channel aggregate now applies the same lead ownership/workspace filter as its conversation list; regression test `tests/unit/dashboard-messaging-tenant-isolation.test.ts`; exact head CI #49294198020 | Implemented + automated CI verified on `36c2df3`; broader messaging resource coverage still requires inventory |
| Workspace tenant isolation — benchmarks | Explicit workspace benchmark selection checks active OrgMember; implicit workspace scope and comparison set derive from active membership; test `tests/unit/analytics-benchmarks-membership.test.ts`; exact head CI #49294198020 | Implemented + automated CI verified on `36c2df3`; broader analytics route and cache coverage pending |
| Workspace tenant isolation — settings roster | Dashboard settings require active membership and scope roster/invites to active members in the current org; test `tests/unit/dashboard-settings-membership.test.ts`; exact head CI #49294198020 | Implemented + automated CI verified on `36c2df3` |
| Central session membership | `src/lib/auth.ts::getAuthUser` revalidates user active/deleted state and persisted active membership; workspace role comes from OrgMember | Source inspected; existing tests in exact-head suite pass; no real browser/two-session test |
| Resource ownership inventory | [PR #161](https://github.com/Hugs-4-Bugs/AQ-OS/pull/161), `docs/security/PHASE1-TENANT-ISOLATION-INVENTORY.md` | Draft documentation PR; incomplete inventory, not accepted |
| Audit event completeness/atomicity | `src/lib/auth.ts::logAuthEvent`, `src/lib/security/audit-chain.ts`, `AuditLog.sequence` schema and membership/invitation route write paths | Not verified / blocking. Current process-local sequencing + best-effort persistence does not establish transactional or multi-instance guarantees |
| Owner transfer/last owner | `src/lib/workspace-access-guard.ts` protects immutable owner and prohibits self-management; no explicit transfer/succession lifecycle contract and concurrency tests found | Not implemented/accepted; policy and tests required |
| DB migration/restore and concurrency | Exact-head CI migration fixture is disposable; seat concurrency tests use SQLite | CI fixture PASS only; production restore and PostgreSQL concurrency pending |
| Live invite/payment acceptance | Resend/SMTP and Stripe/Razorpay service code plus mocks | Live provider delivery/webhook/reconciliation not verified |
| Two-account browser acceptance | No local authenticated browser sessions accessed | Pending; must run in authorized local environment |

### Exact-head automation evidence

- Branch `test`, SHA `36c2df30357694388996cebaeeef78fd024821e1`.
- GitHub Actions [#49294198020](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/49294198020): all required jobs SUCCESS — TypeScript/ESLint, complete Vitest suite, production build.
- Automated success is not a substitute for production PostgreSQL/restore, live providers, or two-user browser acceptance.

Phase 1 remains **IN PROGRESS / NOT COMPLETE**. No merge or Phase 2 start until every blocking item has evidence.



## Phase 1 P0-1 tenant/resource authorization audit — 2026-12-26

| Resource boundary | Exact source and regression evidence | Status on `test` |
|---|---|---|
| Deal as a lead child | `src/app/api/deals/[id]/route.ts`; `tests/unit/deal-child-tenant-isolation.test.ts`; exact-head CI [#51986987284](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51986987284) | Implemented and automated-tested: parent lead owner/same non-null workspace predicate is applied to PATCH read/write and stage side effects. Standalone deals list remains owner-only. Not merged to develop. |
| Lead follow-up reminder child | `src/app/api/leads/[id]/reminders/route.ts`; `tests/unit/reminder-child-tenant-isolation.test.ts`; exact-head CI #51986987284 | Implemented and automated-tested: PATCH uses both reminder ID and parent lead ID in the mutation; foreign child IDs cannot be changed through another lead's route. Not merged to develop. |
| Reply-driven meeting orchestration | `src/lib/meetings/meeting-orchestration-service.ts`; `tests/unit/meeting-orchestration-tenant-isolation.test.ts`; exact-head CI #51986987284 | Implemented and automated-tested: the existing owner-only execution resolver runs before autonomy/calendar/meeting work. Not merged to develop. |
| Meeting-to-CRM side effects | `src/lib/meetings/crm-sync.ts`; `tests/unit/meeting-crm-sync-tenant-isolation.test.ts`; exact-head CI #51986987284 | Implemented and automated-tested: existing linked-resource authorization runs before the four exported CRM sync/completion/cancellation paths write CRM or meeting side effects. Not merged to develop. |
| Single-item notification mutations | `src/app/api/notifications/[id]/route.ts`, `src/app/api/notifications/[id]/read/route.ts`, `src/app/api/notifications/mark-read/route.ts`, `src/lib/notification-engine.ts`; `tests/unit/notification-tenant-isolation.test.ts`; exact-head CI #51986987284 | Implemented and automated-tested: owner ID remains in the database update/delete predicate; race-denied writes do not emit subsequent audit/realtime events. Not merged to develop. |

### Current exact-head evidence

- Implementation head: `3f83354cba4d3fe3d5f479da2e742231f5d04814` on `test`.
- Actions [#51986987284](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51986987284): TypeScript/ESLint, production build and complete Vitest suite all SUCCESS; **3,838 passed, 6 skipped** across 229 files (227 passed, 2 skipped). Disposable migration apply/rollback and isolated HTTP integration DB preparation passed.
- PR #160 remains open/unmerged; `develop` remains `f76726d76528b5dda0e238c78be7c160a4aee679`. This is test-branch evidence only.
- The broader tenant/resource inventory remains PARTIAL. The 228 route candidates are a classification workload, not 228 confirmed vulnerabilities.
- Lead export scope contains a conflict in the draft inventory (optional workspace scope in the resource table vs owner-only in the detailed note). No behavior was changed; owner decision is required.
- Independent review of the latest final diff remains pending because the connected Codex review service reported its usage limit. Prior resolved review threads are not a review of this current head.
- No local Mac, two-account browser, live email/payment, PostgreSQL concurrency, production restore or production verification is claimed.

**Phase 1 P0-1 status: IN PROGRESS / NOT COMPLETE. Do not begin P0-2 until the remaining route/service classification and owner decision are completed.**


## Documentation checkpoint exact-head verification — 2026-12-26

- Current `test` branch head: `d3ded3f9bba04cab9e220063029f24f8c4cad067` (documentation-only commit after source implementation head `3f83354cba4d3fe3d5f479da2e742231f5d04814`).
- Exact-head Actions [#51988338052](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51988338052): **SUCCESS** — TypeScript/ESLint, complete Vitest unit/integration suite, and production build all passed. Full suite: 3,838 passed, 6 skipped across 229 files (227 passed, 2 skipped).
- Documentation changes verified by this run: `docs/product/PHASE-EXECUTION-LEDGER.md`, `docs/product/REQUIREMENTS-TRACEABILITY.md`, `ACQUISITIONOS_CURRENT_STATE.md`, and `ACQUISITIONOS_CODEBASE_MANIFEST.json`.
- No application source changed in the documentation checkpoint commit. PR #160 remains open/unmerged; `develop` remains `f76726d76528b5dda0e238c78be7c160a4aee679`.
- Phase 1 P0-1 remains **IN PROGRESS / NOT COMPLETE**.


## Phase 2 — Provider credential and usage control plane (owner-authorized early start, 2026-12-28)

| Requirement | Current source evidence | Status on test |
|---|---|---|
| BYOK credential encryption and masking | src/lib/crypto/encryption.ts; src/lib/ai/user-ai-provider-service.ts; /api/integrations/ai-providers | Existing AES-256-GCM storage and masked API projections present; encryption-key fallback/rotation review remains open. |
| Request-scoped credential execution | src/lib/ai/ai-provider.ts; src/lib/ai/orchestrator.ts; src/lib/ai/agent-runtime.ts | Credential passed in runtime options, not written to process.env in inspected paths; orchestration/agent call-site concurrency regression coverage remains to be completed. |
| Fail closed after BYOK failure | src/lib/ai/user-ai-provider-service.ts; tests/unit/agent-encryption.test.ts | Fixed on test: existing inactive/invalid BYOK rows no longer fall through to platform credentials; tests added. Await exact-head CI. |
| Managed credential opt-in and entitlement | Provider resolver and canonical entitlement service | NOT IMPLEMENTED. Plan-to-managed-provider entitlement mapping is unspecified; do not infer plan access. |
| User/workspace credential ownership | UserAIProvider schema and provider APIs | User-scoped BYOK present; workspace-scoped credential ownership/control has not been demonstrated. |
| Rotation, revocation and lifecycle audit | Provider connect/disconnect/model-preference endpoints | Replace/delete paths exist; atomic actor-attributed audit coverage and explicit rotation semantics remain incomplete. |
| Usage attribution, cost and hard budgets | ai-provider.ts, usage/cost services, entitlement/credit services | Per-user usage records exist; provider-specific cost budget, hard ceiling and consistent provider limits require audit and tests. |
| Safe diagnostics and secret redaction | provider failure classifier, logger, validation endpoints | Partial: validation error length is capped and provider-failure logs summarize classes; full secret-scan/log-redaction coverage remains open. |

**Phase 2 status:** IN PROGRESS — OWNER-AUTHORIZED EARLY START. Phase 1 remains IN PROGRESS / NOT ACCEPTED; this traceability entry does not imply Phase 1 completion or authorize merge/deployment.


## Phase 2 provider-control-plane evidence update — 2026-12-28

| Requirement | Current source / test anchors | State at `test` head `070955f607cae6507d4968f7efe4763782a9352a` |
|---|---|---|
| BYOK encryption, masked projection and user-scoped storage | `src/lib/crypto/encryption.ts`; `src/lib/ai/user-ai-provider-service.ts`; `/api/integrations/ai-providers` | Existing per-user AES-GCM storage/hint masking; dedicated encryption key and rotation/legacy ciphertext plan remain unresolved. |
| No silent platform fallback after saved BYOK failure | `src/lib/ai/user-ai-provider-service.ts`; `tests/unit/agent-encryption.test.ts`; `tests/unit/ai-provider-configuration-route.test.ts` | Implemented on test; inactive/invalid/corrupt BYOK rows block platform fallback in runtime and status projection. |
| Explicit validation before enabling a new BYOK key | `src/lib/ai/user-ai-provider-service.ts`; `src/lib/ai/model-discovery.ts`; `/api/integrations/ai-providers/validate`; `ai-providers-panel.tsx` | Implemented on test; saved keys begin inactive; explicit validation alone can use pending credential and promote only after successful test. |
| Stale credential rotation race protection | `markProviderValidated`, `markProviderInvalid`; `tests/unit/agent-encryption.test.ts` | Source/test implemented: validation success/failure is bound to exact encrypted credential fingerprint. |
| Credential lifecycle audit | `recordCredentialAudit`; `src/lib/security/audit-chain.ts`; `tests/unit/agent-encryption.test.ts` | Source/test implemented for connect/replace, preferences, disconnect, activation and invalidation; audit insert shares the mutation transaction and failure propagates. |
| Request-scoped execution/no per-user env mutation | `src/lib/ai/ai-provider.ts`; `src/lib/ai/orchestrator.ts`; `src/lib/ai/agent-runtime.ts`; `tests/unit/provider-routing.test.ts`; `tests/unit/multi-model-orchestration.test.ts` | Request-scoped credential option exists and is used in inspected paths; current two-user provider routing test exists. More execution-boundary concurrency proof remains pending. |
| Managed credentials explicit opt-in and entitlement | `resolveProviderApiKey`; `src/lib/entitlement-service.ts` | NOT COMPLETE. Plan mapping and user opt-in policy are not specified; no entitlement decision inferred. |
| Workspace-level credential ownership | `UserAIProvider` Prisma model and provider routes | User-scoped only; workspace credential sharing/roles/admin policy not specified or implemented. |
| Provider usage and hard cost budgets | `src/lib/ai-cost-tracker.ts`; `src/lib/ai/ai-provider.ts`; `AiCostRecord`, `UsageTracking`, `ModelInvocation` | INCOMPLETE: cost ledger is not connected to central provider calls; legacy/partial model prices and post-record alerting do not establish a pre-call hard spend ceiling. |
| Safe provider diagnostics | `src/lib/ai/provider-secret-redaction.ts`; `src/lib/ai/ai-provider.ts`; validation route; `tests/unit/provider-secret-redaction.test.ts`, `tests/unit/provider-routing.test.ts`, `tests/unit/ai-provider-validation-route.test.ts` | Source/test added: common provider keys, bearer tokens and URL credentials are redacted before result/API/health persistence. Exact-head CI pending. |

**Phase 2 status:** IN PROGRESS — OWNER-AUTHORIZED EARLY START. Exact-head CI run #52316343410 was pending/queued at this checkpoint. Phase 1 remains IN PROGRESS / NOT ACCEPTED. No merge or deployment is authorized.
