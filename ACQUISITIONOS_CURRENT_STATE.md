## W4-B governance session — 2027-01-02 (warmup verification, meeting-recording governance chain, opportunity-report quality, proposal governance)

Swarm subagent W4-B on the `swarm-integration` worktree (no commits made; working tree only). Scope: Mandate §9 warmup/reputation verification, §10 recording-governance prerequisite chain, §12 opportunity-report evidence quality, §13 proposal governance. New modules: `src/lib/meetings/recording-governance.ts` (consent records + withdrawal, authorization gate, https-only storage restrictions, 90-day retention + purge with redacted trail, owner-scoped access, audit records, verbatim disclosures — stored under `__recordingGovernance` in `Meeting.metadata`; recording EXECUTION stays disabled, meeting intelligence still refuses recording/transcription with 501); `src/lib/prospecting/report-quality.ts` (five-section report structure: verified facts / source-derived observations / AI inferences / recommendations / unknowns; unsupported-claim detection with blocking severities; data freshness with failed-source safety; persisted via `PipelineStrategy.reportQuality` and stamped `PipelineResearch.capturedAt` + measured evidence manifest); `src/lib/deals/proposal-governance.ts` (structured proposal envelope with provenance-labeled scope/pricing/terms/validity from real deal fields, versioned append-only journal in LeadActivity, draft→pending_approval→final/rejected approval workflow, guaranteed-outcome/invented-percentage/ROI-multiplier/currency guardrails that BLOCK approval, markdown+JSON export, audit + ownership checks). Wiring: `meeting-orchestration-service.updateMeeting` now gates `recordingUrl` writes through the governance chain (409-ready governed refusal in the meetings/[id] API); `/api/sales-assistant` generate_proposal records governed versions and surfaces claim flags, and its prompt no longer asks the model for ROI multipliers. 72 new tests (26 recording governance + 20 report quality + 26 proposal governance); all scoped suites green (§9 baseline 118 passed unchanged). No schema changes needed. Known test-infra flake: large parallel vitest runs can race on the shared `test-schema.db` fixture (pre-existing, reproduced on untouched suites); scoped batches run clean.

## Database recovery + Phase 1 owner transfer + Phase 2 credential control plane — 2027-01-01 (fifth session, base 05903687b)

The existing application database `db/custom.db` is RECONCILED and CONNECTED: 115→176 tables, 29/29 migrations, `_prisma_migrations` baselined, integrity ok, 43 users + 536 leads preserved with zero row loss (atomic transaction, pre-verified on a copy, backups outside the repo — see PHASE-EXECUTION-LEDGER top entry). New this session: workspace ownership transfer + DB-level single-active-owner invariant (Phase 1 P0), workspace provider credential + budget control plane with central credential resolution for Apollo/MillionVerifier/Hunter/Companies House and a Provider Config dashboard tab (Phase 2). 13 new integration tests; scoped tsc 0; ESLint 0; regression suites green. Phase gates unchanged: Phase 1 IN PROGRESS / NOT ACCEPTED; Phase 2 IN PROGRESS (owner-authorized early start); Phases 3–10 NOT STARTED.

## Global discovery ecosystem + MillionVerifier verification — 2026-12-31 (fourth session, base 768e0a2b0, delivered 8262b2546)

Parity-verified worktree at `8262b2546` (= origin/test after push; CI run 53021492242). Implemented the global-discovery/email-verification assignment in the governance-permitted Phase-3-preparation scope: 6 new official-API source adapters (GLEIF / SEC EDGAR / UK Companies House / Wikidata / OpenStreetMap / Hunter-email-finding) with a capability-priced-attributed source registry (paid-only sources documented, NOT selectable; no cosmetic entries) and an additive 11-source fan-out (Apollo FIRST, pre-existing order invariant-tested); Apollo completion (people search, enrichment, credit-free key validation, usage accounting, providerRecordId provenance); MillionVerifier correctness fix (live-contract result mapping — the old adapter misclassified catch_all as invalid) plus the full bulk verification pipeline (upload → poll → idempotent reconcile, per-status counts, partial-failure recording, insufficient-credit handling, tenant-safe routes); additive migration 20261231220000 verified on an isolated fresh DB (27/27, zero drift). Verification: tsc 0 / ESLint 0 / 90 new mocked tests / full suite 5,475 passed vs 2 documented environment-caused failures (auth flake in isolation-green; sandbox-path guard CI-green). Full record: docs/product/REQUIREMENTS-TRACEABILITY.md top entry; catalogue: docs/integrations/DISCOVERY-SOURCE-CATALOGUE.md. Phase 3 remains NOT STARTED (blocked by Phase 2 exit); no phase transition, closure or live paid provider claim. Issue updates remain blocked by the PAT's missing Issues-write scope (403 re-verified; payloads ready at scripts/update_issues_20261231.py).

## Product-readiness defect fixes — 2026-12-31 (third session, base 3fce2c3bc)

Parity-verified fresh single-branch clone at `3fce2c3bcb37d3d2f6be7fff9d61736d323c7521` (= GitHub origin/test HEAD; the previous session's aq-os workspace was lost to a sandbox recycle, so this session re-cloned and re-verified). Five workstreams completed, all committed on test:

- **Migration chain repaired (P0):** fresh-DB `prisma migrate deploy` previously failed at `20261031110000` (`no such table: main.AutopilotRun`), then `20261230120000` (ProspectPipeline) and `20261230150000` (Task). Root cause: 47 tables + 93 columns in schema.prisma were applied historically via `db push`/drift scripts and never captured by any migration. Fix: `20261031050000_schema_chain_table_completion` (inserted; CREATE TABLE IF NOT EXISTS x47 + 3 chain-only tables + 180 indexes; excludes columns/indexes later migrations create) + `20261231200000_schema_chain_column_completion` (appended; 93 ALTER ADD COLUMN + remaining indexes). Verified by `scripts/verify-migration-chain.sh` (+`scripts/migration-smoke.mjs`): fresh deploy 26/26 migrations; runtime smoke across user/lead/deal/autopilot/task+meeting/AiUsageEvent/ProspectPipeline/subscription on the fresh DB; existing drift-DB copy: repair1 = 237 statements 0 errors, repair2 = 33 applied + 91 expected duplicate-column skips, 43 users/536 leads preserved, integrity ok. (AiUsageEvent naming: migration creates "AIUsageEvent", schema expects "AiUsageEvent" — SQLite identifiers are case-insensitive so runtime is correct; documented in the repair header.)
- **Payments — no dead checkout (P0):** upgrade-modal `gateway_not_configured` state (honest explanation + real support-ticket flow) when neither Stripe nor Razorpay is configured; Admin → Billing → new "Gateway Setup" card consuming the existing admin-only `/api/payments/config-status` (exact missing env var names per provider, never values). Existing checkout/webhook/idempotency untouched — 90 payment tests pass.
- **Email dev/test transport:** `dev-capture` file transport in `src/lib/email.ts` (NODE_ENV≠production + EMAIL_DEV_CAPTURE=true; writes JSON captures to `.dev-emails/`, capped 200; provider annotated `dev-capture`; hard production gate). Auth e2e via dev transport tested (OTP + magic-link captured with tokens). 13 email tests.
- **Apollo — primary discovery source (P0):** `searchApollo` adapter on the official Apollo.io Organization Search API (POST api/v1/mixed_companies/search, X-Api-Key, 1 credit/page; condition-driven pagination; 401/403/429/no-results honest classification; never scrapes/fabricates), first in registry + ALL_DISCOVERY_SOURCES (8) + source selector (PRIMARY badge); VALID_SOURCES updated; 11 mocked-provider tests; LEAD-DISCOVERY.md Apollo section + current-vs-historical catalogue comparison (Apollo never existed before; no historical source missing).
- **Feature inventory (audit deliverable):** `docs/product/FEATURE-INVENTORY.md` — programmatic scan (702 API routes / 173 models / 316 test files), Feature → UI → API → Service → DB → Provider → Tests → Status with honest classifications.
- **Security:** committed secret files confirmed removed; `npm audit --omit=dev` = 18 advisories remaining, ALL requiring breaking major upgrades (owner decision; prisma 6.19.2→6.19.3 + effect 3.18.4→3.21.0 applied as safe in-range updates, verified); `scripts/security-scan.sh` clean of new high findings.
- **Verification:** tsc 0 errors; ESLint 0 errors (20 pre-existing warnings unchanged); full suite run in 10 chunks: **5,368 passed / 19 failed / 6 skipped** — the 19 are exactly the documented environment-dependent set (18 auth-api HTTP tests needing the CI dev server + 1 sandbox-path SAFETY guard), zero regressions. Production build OOM-killed by sandbox memory (documented house precedent; CI runs it). Migration chain verification: see above.
- **Sandbox notes (honest):** `npx` in this sandbox wipes `node_modules/.bin` (worked around via direct binaries + per-run `bun install`); disk ENOSPC from vitest per-worker DBs required cleanup (`.test-db-isolated`); a background process trims node_modules over time. None of these affect CI.

## 2027-01-02 — NEW-01..NEW-12 milestone closure pass (third session)

On HEAD 52cde909: six parallel clause-by-clause audit agents verified all 25 still-open NEW sub-issues; the found gaps were fixed (external-actions scheduledFor/mediaUrl route pass-through; bounce→unified-suppression sync; diagnostics preview/attach UI in the support form with explicit opt-in; Autopilot create-dialog pre-config estimate; drafts queueStats + status/platform filters; 60 new tests incl. the two documented NEW-01 residuals and the honest verified-signin auth-api flow) and the stale docs were corrected (privacy-policy DPA overclaim, NEW-12/S1 test counts, superseded-items record, social route docs, env.example). Gates: 6,091 tests passing / 0 failed, touched-file lint clean, scoped tsc 0 errors. All details: docs/product/REQUIREMENTS-TRACEABILITY.md (top entry).

## NEW-04..NEW-12 expansion implementation — 2026-12-31

## 2026-12-31 — NEW-01..NEW-12 remaining-work completion (second session)

On top of the NEW-04..NEW-12 cycle below, this session completed: NEW-12 security remediation (committed credentials removed; dependencies 62→14 with real compensating controls), the NEW-11 functional foundation (S1-S5: relationships, workflow rules, segments, campaigns, business-unit reporting — see docs/product/enterprise/ENTERPRISE-EXTENSIONS-SPEC.md status table), NEW-02 warmup provider abstraction, NEW-03 social connection governance, NEW-05 stage-history auditability + honest deal-pipeline analytics, NEW-06/07 reconciliation + MCP resources, NEW-09 onboarding tab + redacted diagnostics, NEW-10 Autopilot pre-approval estimates, and the NEW-01 #219-#222 coverage audit with one genuine duplicate-proposal defect fixed. All details, test counts and commit SHAs: docs/product/REQUIREMENTS-TRACEABILITY.md (top entry).


- **Recovery note:** an interrupted execution's unpushed workspace was lost to a sandbox recycle; all work below was rebuilt this session on top of baseline `6f070723f` and pushed in coherent batches. Nothing from the lost workspace was assumed — every package below was re-implemented and re-verified.
- **Data foundation (commit 9c3bc95d7):** six additive migrations (`20261230150000_meeting_intelligence` .. `20261230200000_enterprise_custom_objects`) — 15 plain tables (MeetingIntelligence; Company/LeadCompany/CustomFieldDefinition/CustomFieldValue/SavedView; WebhookEndpoint/WebhookDelivery; IntegrationConnection/SyncRun/SyncConflict; AdoptionEvent; CustomObject/CustomObjectField/CustomObjectRecord) + `Task.meetingId` (indexed) + `Lead.customStageId`. No foreign keys; tenant isolation in the service layer; partial unique indexes where SQLite NULL-distinct semantics would weaken uniqueness. Verification: baseline apply + constraint checks + `prisma migrate diff` EMPTY vs schema.prisma + rollback leaves all 141 baseline tables intact.
- **NEW-04 (commit 072f5b97b, 51 tests):** meeting-intelligence-service (pure-rules classifyNoteText with verbatim evidence quotes, tenant-guarded upsert, extractFromNotes with research snapshot, bounded follow-up tasks, confirmPipelineUpdate ALWAYS via moveLeadToStage; recording/transcription refused 501 at service+route+UI and remains disabled). Routes `/api/meetings/[id]/intelligence` (+extract/pipeline-update/follow-ups). UI meeting-intelligence-panel.
- **NEW-05 (commit 2db37e1c5, 156 tests):** `src/lib/crm/` 7 services (company/custom-field/saved-view/bulk-operations/import-export RFC-4180/dedupe-merge/custom-stages over the existing PipelineCustomStage) + `/api/crm/**` (16 routes) + CRM dashboard tab. Saved views use per-entity ALLOWED-FIELDS whitelists (no raw SQL); bulk ops bounded + per-lead tenant guards with honest partial failures; import dryRun + line-numbered errors + dedupe.
- **NEW-07 (commit 4d0e23af6, 101 tests):** `src/lib/api-v1/` (middleware reusing verifyApiKey fail-closed + sliding-window 429/Retry-After + recordApiKeyUsage fault-tolerant + uniform {error:{code,message,requestId}}; scope-map; tenant-scoped lead-queries with plan lead-limit enforcement), `/api/v1/leads|meetings|deals|workspace`; `src/lib/webhooks/outbound-webhook-service.ts` (https-only, AES-256-GCM secret with one-time reveal, idempotent eventId + monotonic sequence, injected-fetch processDueDeliveries, HMAC-SHA256 `eventId.timestamp.payload`, backoff 30s..1h, dead after 6, auto-pause after 10, replay, timing-safe verify) + management routes + never-throw event wiring at lead-created / moveLeadToStage / deal won|lost; MCP `/api/mcp` JSON-RPC 2.0 (3 read-only tools, API-key auth). Webhooks dashboard tab.
- **NEW-08 (commit f0dce45ee, 159 tests):** `src/lib/integrations/` (connector-registry with INJECTED Transport, generic-rest + csv-source connectors, field-mapping 9-field Lead whitelist + 7 transforms, sync-engine with per-batch cursor persistence + 3-tier dedupe + per-policy conflict resolution (never silent overwrites), connection-service with activation gated on a passing test + disconnect revocation, conflict-service) + `/api/integrations/connections|connectors|conflicts` routes + Integrations tab. Zero real network calls in tests.
- **NEW-06 + NEW-02 remainder (commit c409b093a, 131 tests):** `src/lib/analytics/metrics/` (31-definition catalog with exact formulas/sources/dedupKey/observed-vs-derived; sender_reputation + email_warmup_progress honestly unavailable; computation tenant-scoped, zero-denominator→null; CSV/JSON exports with watermark) + routes `/api/analytics/metrics(+/catalog,/export)`; `src/lib/email/sender-domain-auth-service.ts` (SPF/DKIM best-effort multi-selector/DMARC via injected resolver; DNS failure→unknown) + `campaign-health-service.ts` (documented 5%/>=20 rule) + `/api/email/deliverability/*` routes. Metrics dashboard tab. Warmup NOT implemented (no authorized provider contract).
- **NEW-09 + NEW-10 (commit 9342884d9, 137 tests):** `src/lib/onboarding/` (12-step guide completing only on real artifacts; idempotent recordAdoptionEvent via unique constraint; 7 authored education articles) + `/api/onboarding/guide|education|feedback` (FeedbackReport with ticket); `src/lib/billing/` (plan-catalog importing ONLY existing approved constants with notConfigured honesty; credit-transparency with explainRejection that EXPLAINS existing checks without bypassing; provider-spend separation with notAvailable honesty; plan-transitions diff with explicit no-auto-charge statement) + billing/credits routes + Plans & Credits tab.
- **NEW-11 (commit 1a0c8972a, 94 tests):** `src/lib/custom-objects/` (owner/admin-gated DDL, apiName reserved-words + immutability, required-field-on-nonempty rejection, force-archive, member-writes-own record rules, safe in-memory predicate builder) + `/api/custom-objects/**` + Custom Objects tab + **spec-first** `docs/product/enterprise/ENTERPRISE-EXTENSIONS-SPEC.md` (relationships / advanced workflow config / enterprise segmentation / marketing automation + campaign orchestration / business-unit reporting / integration surfaces — all [STATUS: SPEC ONLY] with data models, threat models, migrations, acceptance criteria and PENDING owner decisions).
- **NEW-12 (commit f93044bf9, 82 tests — corrected 2027-01-02: the original "97" overcounted; the four suites are 16+20+21+25):** `src/lib/security/` additions — data-inventory (29 real-schema entries, DMMF-verified integrity), retention-policy-service (documented catalog; AuditLog/billing PROTECTED from purge; dryRun default; bounded audited deletes), access-review-service (rule-based documented findings from real signals), vulnerability-scan (16 secret patterns with mandatory redaction — corrected 2027-01-02: the original "17" miscounted; npm-audit summarizer), enterprise-evidence (readiness-NOT-certification disclosures; fs-verified file claims; 8 honest notImplemented items) + `/api/admin/security/{data-inventory,retention,access-review,vulnerability-scan,evidence}` + `scripts/security-scan.sh` + `docs/security/ENTERPRISE-EVIDENCE-PACK.md`. REAL pre-existing findings flagged: committed session JWTs in `scripts/.repro-cookies*.txt`+`.t-*.txt` (HIGH — revoke/remove), 62 dependency vulnerabilities (4 critical/39 high/17 moderate/2 low).
- **Verification:** per-wave focused tests (NEW-04 51, NEW-05 156, NEW-07 101, NEW-08 159, NEW-06/02 131, NEW-09/10 137, NEW-11 94, NEW-12 97 = 926 new tests, all green locally one file at a time); scoped tsc 0 errors per wave over the full changed-file import graphs; ESLint clean. Exact-head CI green at every pushed wave: run 52802038223 (2db37e1c5), 52807244233 (2efeb9eea), 52812170866 (c2a336913), **52816622867 (final head ceb8b87c7 — Unit and integration tests + TypeScript and lint + Production build all SUCCESS)**. Local full-suite run in this sandbox is OOM-constrained (documented precedent); CI is the authoritative full-suite gate per house convention.
- **Issue-update limitation (honest):** the available PAT has Contents-write (pushes verified) but GitHub rejects issue comments/closures with 403 "Resource not accessible by personal access token" (verified on POST comment and PATCH issue). Prepared evidence comments for all 12 parents + 41 children exist at `scripts/post_expansion_evidence.py` (outside the repo) ready to run with an Issues-write token; NO issue comment or closure is claimed as posted. All 12 parents + 40 children remain open; #238 remains the closed duplicate of #239.
- **Deliberately NOT implemented (each documented in code/spec):** mailbox warmup (no authorized provider contract); sender reputation feed (no data source); social publishing/account connections (platform policy; draft-only by design); meeting recording/transcription (consent/legal/retention gating absent); custom-object relationships + enterprise workflow config + segmentation + marketing automation + business-unit reporting (spec-only, NEW-11 doc); private-beta explanation surface; redacted support diagnostics; Autopilot pre-approval consumption estimate UI.
- Phase status unchanged (Phase 1 #150 IN PROGRESS — NOT ACCEPTED; Phase 2 #151 owner-authorized early start; Phases 3-10 NOT STARTED). No consent, rate-limit, credit, entitlement, approval or tenant-isolation control was removed or weakened anywhere in this cycle.

## NEW-02 email verification + NEW-03 social draft library — 2026-12-30

- **NEW-02 core implemented:** verification service (syntax, bounded MX, configurable MillionVerifier adapter, honest `unknown` without a provider, freshness-cached persistence, safe provider failure) + pre-send eligibility gate (suppression/unsubscribe/hard-bounce/verification) wired into the sequence engine and outreach dispatch with the DOCUMENTED at-least-once dispatch contract preserved (duplicate-prevention capability implemented, not enabled — owner decision). Migrations `20261230130000_email_verification_foundation`. 43 unit tests. NOT implemented: SPF/DKIM/DMARC visibility, sender-domain verification, warmup (no authorized provider contract).
- **NEW-03 implemented:** draft-only social library (service + `/api/social/drafts` API + Social Drafts dashboard tab) with platform character limits, bounded revision history, human-approval boundary (handoff impossible without approval) and tenant isolation; no publishing path exists (honest limitation disclosed). Migration `20261230140000_social_draft_library`. 16 unit tests.
- **Local verification:** tsc 0 errors; lint 0 errors; focused+related 180 tests green; clean full suite **3949 passed / 19 failed / 6 skipped** (the 19 = documented environment-dependent set: 18 auth-api HTTP tests needing the CI dev server + 1 sandbox-path SAFETY guard; zero regressions).
- **Phase position unchanged:** Phase 1 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 IN PROGRESS (owner-authorized early start); Phases 3-10 NOT STARTED.

## CI repair slice on 35ebd406 — 2026-12-30

- **Base head:** `35ebd406c470e9915aa01fb8bcbb3b8f6843686f` (whose CI run 52723835617 failed the Vitest and TypeScript jobs). This slice repairs the failing tests; no runtime code changed.
- **Root causes fixed:** 37 tsc errors (extra `undefined as never` second arguments to 1-parameter route handlers; three fixture/contract mismatches) and the CI-only `ai-flow` failure (consent granted → `analyzeLead` still failed → refund → `expected 50 to be 45`) caused by `callZAI()`'s host `.z-ai-config` pre-flight on secretless CI runners. The test now mocks the gateway status (established convention; no secrets), as does `ai-load` whose CI run had been a silent no-op for the same reason.
- **Local verification on this head + fixes:** tsc clean; lint 0 errors; full suite 3890 passed / 19 failed / 6 skipped — zero failures in the new E2E/load/unit suites; the 19 known failures individually re-evaluated (18 auth-api HTTP tests verified passing against a locally started `next dev`; 1 sandbox-path SAFETY guard that passes on CI runners).
- **Migration verification:** 22/22 assertions of the workspace-seat/audit-chain apply+rollback (local python-sqlite3 replica; sqlite3 CLI absent in sandbox, CI runs the script itself).
- **Phase position unchanged:** Phase 1 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 IN PROGRESS (owner-authorized early start); Phases 3-10 NOT STARTED.

## NEW-01 / EXP-01 12-stage workflow integrity slice — 2026-12-30

- **Base head:** `48ae90745a745e2cd8afd418da7a2ba6ed932570` on `test` (synchronized fresh single-branch clone at `/home/z/my-project/aqos`; workspace HEAD proven equal to `origin/test` before any edit). This slice commits on top of that head.
- **What changed (files):** `src/lib/lead-stage-vocabulary.ts` (NEW — canonical `Lead.stage` vocabulary, unambiguous aliases, pre-proposal gate set); `src/lib/pipeline-service.ts` (moveLeadToStage validates + normalizes; unknown → rejected; idempotent no-op preserved); `src/app/api/leads/[id]/deals/route.ts` (canonical `proposal_sent` write; canonical pre-proposal gate incl. post-meeting stages); `src/lib/autonomous-outreach-engine.ts` (`meeting_booked` → `meeting_scheduled`; `determineNextStage` exported); `src/lib/types.ts` + `src/components/dashboard/pipeline-tab.tsx` (display-safety for canonical values; column set unchanged); `src/lib/notification-service.ts` (+`ai_analysis_complete`, the one remaining established type found by a full producer/consumer audit); `tests/unit/lead-stage-vocabulary.test.ts`, `tests/unit/move-stage-canonicalization.test.ts`, `tests/unit/deal-proposal-stage-canonicalization.test.ts`, `tests/unit/autonomous-engine-stage-targets.test.ts`, `tests/e2e/twelve-stage-lifecycle.test.ts` (NEW suites, 42 tests); governance docs (ledger, traceability, this file, codebase manifest).
- **Verification:** focused+related 97/97; full suite 3,940 passed / 19 failed / 6 skipped vs baseline 3,898/19/6 (same known environment-dependent failures, zero new); tsc clean; lint clean; production build OOM-killed by sandbox memory (CI runs it). Exact-head CI evidence recorded on the NEW-01 issues after push.
- **No control removed:** all consent, approval, credit, quota, entitlement, rate-limit and tenant-isolation controls remain intact and covered by regression suites. No live provider call, real outreach, payment or production system was touched.
- **Phase position unchanged:** Phase 1 IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; Phase 2 IN PROGRESS (owner-authorized early start); Phases 3–10 NOT STARTED. NEW-01 acceptance decisions live on issues #207/#219–#222.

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

## Latest Phase 2 provider-control-plane checkpoint — 2026-12-28

- **Owner-authorized phase position:** Phase 2 / issue #151 is IN PROGRESS on `test` under the narrow exception recorded in FINAL-EXECUTION-RULE §9 and AGENTS §51. Phase 1 / #150 remains IN PROGRESS — NOT COMPLETE / NOT ACCEPTED; no Phase 1 gate is waived. Phases 3–10 remain NOT STARTED.
- **Implementation/test head:** `070955f607cae6507d4968f7efe4763782a9352a`. Exact-head CI [#52316343410](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52316343410) was pending/queued when this checkpoint was written. No CI, local, live-provider or production pass is claimed.
- BYOK resolver and provider-settings availability now share fail-closed semantics: any saved inactive/invalid/corrupt row blocks platform fallback. Newly connected/replaced BYOK keys stay inactive until explicit provider validation succeeds.
- Explicit validation can resolve a pending saved key without making it eligible for inference. Activation is transactionally audited and compare-and-set against the SHA-256 fingerprint of the encrypted credential; stale success/failure responses cannot activate or invalidate a rotated key.
- Connect/replace, preferences, disconnect, successful validation and invalidation now write actor-attributed audit events inside the same database transaction as the mutation. Failure to persist the required audit event aborts the mutation.
- Provider diagnostics are redacted before API response, central AI completion error return, and provider-health persistence. Regression tests added for credential versions, audit rollback, stale validation, status projection, and redaction.
- Existing architecture already contains per-user AES-GCM storage, masked key hints, request-scoped credential options, and usage tracking. The inspected provider/orchestrator/agent paths do not mutate `process.env` with per-user credentials.
- **Open Phase 2 blockers:** managed-credential opt-in/entitlement mapping (owner policy not specified); workspace credential sharing/ownership policy; dedicated encryption-key configuration and rotation/legacy-cipher migration; provider-cost ledger and pre-call hard budget enforcement (existing tracker is incomplete and alert-only); provider-specific limits and cross-tenant execution tests; exact-head CI, local checks, review and acceptance.
- The current budget tracker is not sufficient evidence of a spend ceiling: `recordTokenUsage` is not wired to central provider calls, its model-price map is limited/legacy with average fallback, and budget alerts run after records rather than blocking a request before spend. Existing $10 daily / $200 monthly defaults are alert settings, not verified hard limits.
- No live provider validation, paid model request, production secret or database access, merge, or deployment occurred.

---

## Phase 2 owner-authorized early-start checkpoint — 2026-12-28

- Owner explicitly directed the project to proceed to the next phase. Per the dated exception in docs/product/FINAL-EXECUTION-RULE.md §9 and AGENTS.md §51, Phase 2 / issue #151 is now IN PROGRESS on test despite Phase 1 remaining open.
- Phase 1 / #150 remains **IN PROGRESS — NOT COMPLETE / NOT ACCEPTED**. Existing blockers remain unchanged; no Phase 1 criterion has been waived, completed by inference, or deleted.
- Phase 2 initial audit found that BYOK credentials are encrypted and passed request-scoped through the inspected orchestration and agent execution paths. Existing UserAIProvider rows marked invalid or inactive were previously skipped and the platform environment key could then be used. This violated the no-silent-fallback-after-BYOK-failure rule.
- Forward fix: src/lib/ai/user-ai-provider-service.ts now treats every existing BYOK row as authoritative. Only status active plus successful decryption resolves the user key; inactive/invalid rows fail closed. isProviderAvailable likewise reports those rows unavailable instead of advertising a platform fallback.
- Commits on test: source a7e397a0d1c90c7933490609da62556686cf22ec; tests d1e618349bc1138eb8701d9b8cd9cfbf31a9209f. Exact-head CI for the latest head has not yet been confirmed.
- Phase 2 remaining work: managed credential opt-in and entitlement enforcement; workspace/user ownership semantics; encryption key configuration and rotation; credential lifecycle audit; provider cost/usage/budget and rate-limit hard ceilings; request-path isolation tests for orchestrator and agent runtime; final review and exact-head verification.
- Managed credential entitlement-to-plan mapping is not specified in issue #151 or the canonical plan matrix. Do not invent it. Managed platform credentials must remain fail-closed until an owner-approved entitlement mapping is recorded.
- No merge, deployment, live provider call, credential test, email, payment or production operation was performed.

---

## Latest governance and owner-provided local verification checkpoint — 2026-12-28

- **GitHub documentation checkpoint before local evidence refresh:** `a5da576176f15261960ad158389f67cbb22caae3` on `test`; PR #160 remains open/unmerged against `develop` at `f76726d76528b5dda0e238c78be7c160a4aee679`. Issue #150 remains open. Recent rule updates were documentation-only; no application source changed.
- **Owner delivery priority:** satisfy explicit, approved client/user requirements with a secure, reliable, fully functional product at current scale. Avoid speculative scaling, perfectionism, broad refactoring or optimization without demonstrated need. This does not waive any approved requirement, security/privacy/data-integrity control, test or evidence gate. The rule is recorded in the final execution rule §8, AGENTS.md §50 and the Phase 1 ledger.
- **Owner-provided local verification was run on the prior synchronized head** `cfc9b427b67463f9e52dafa6b79a17f11802717b`, using Node `v26.7.0` (CI uses Node 20). Isolated SQLite HTTP and suite databases were created. Full Vitest: **3,838 passed, 2 failed, 6 skipped** (230 files: 226 passed, 2 failed, 2 skipped). One failure was the signup HTTP test returning 503 after SMTP authentication was rejected with 535; the other followed the test invocation setting provider variables to empty strings where a test expects `undefined`. No successful SMTP delivery appears in the supplied log.
- **Other local checks:** ESLint completed with 0 errors and 19 warnings. `npx tsc --noEmit` found 4 errors in generated `.next/types` route validators (credit-addons export and three reply-intelligence handler context signatures). `bun run build` completed, but `next.config.ts` has `typescript.ignoreBuildErrors=true`, so the build skipped type validation.
- **Local artifact safety:** the dev server loaded local `.env` and `env-safeguard` created/updated `.env.backup`. The build's `clean-standalone.js` copied `.env` and `db/custom.db` into `.next/standalone`. No deployment is shown. These artifacts must not be uploaded, committed or deployed without security review. The isolated HTTP test server used a separate test DB; the standalone build artifact nevertheless received a copy of `db/custom.db`.
- **Audit finding in signup log:** `logAuthEvent` attempted to JSON.parse plain-text signup details and caught the error, so that auth audit event was not persisted. Track this in the existing Phase 1 transactional-audit work; no new feature scope is created.
- **Verification status:** local verification is **PARTIAL / NOT ACCEPTED** on `cfc9...`; it is not evidence for the newer documentation head. Pull the latest docs head after preserving existing local modifications, then repeat local checks under Node 20 with outbound email disabled or routed to a local sink. Two-account browser, sandbox payment and independent review remain pending. No merge, Phase 2 work, production operation or deployment is authorized.

---
## Latest GitHub-only Phase 1 checkpoint — 2026-12-27

- **Verified source head:** `c4019895af3a82f7bc0e4a27066a8394fdb372d7` on `test`.
- **Exact source-head CI:** [#52149138883](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/52149138883) — SUCCESS. Full unit/integration suite, TypeScript/ESLint and production build all passed.
- **Security fix:** `analyzeLead()` now resolves the lead using the existing owner-only execution resolver before reading cached `LeadAnalysis`. Regression coverage is in `tests/unit/lead-analysis-tenant-isolation.test.ts`.
- **Reviewed safe paths:** the analysis GET endpoint validates `canUserAccessLead`; meeting preparation validates authenticated meeting ownership and linked lead/deal access before calling the meeting assistant.
- **Owner scope:** the functional-first, current-scale amendment is recorded in `docs/product/FINAL-EXECUTION-RULE.md` §8 and `AGENTS.md` §50. PostgreSQL-specific concurrency/migration, cross-process audit sequencing and horizontal-scale/load proof are deferred to a later scale/readiness pass. Single-instance audit/transaction integrity, currently supported DB data preservation, all functional tenant/resource protections, invitations/two-account acceptance, sandbox payment tests where available, exact-head CI and independent review remain required.
- **Still open:** Phase 1 P0-1 route/resource/caller inventory is partial (594 API route files; 228 old name-filtered candidates are not confirmed vulnerabilities); lead-export role/scope policy is unresolved; owner-transfer/succession policy is unresolved; single-instance audit transaction call-site classification is incomplete; local Mac and authenticated two-account browser acceptance are not verified; sandbox/test-mode payment verification depends on authorized credentials; new independent review of current PR head is pending.
- **PR #160:** open and unmerged; **issue #150:** open. No merge, Phase 2 work, production database operation, live payment, actual email or deployment has occurred.
- **Phase status:** Phase 1 **IN PROGRESS / NOT COMPLETE**. Phase 2–10 **NOT STARTED**.
- This checkpoint is GitHub-only. The user's local checkout, local DB, environment files, secrets, real email recipients, payment accounts and production resources were not accessed.

---

## Latest GitHub-only Phase 1 continuation checkpoint — 2026-12-26

- **Current `test` branch head:** `d3ded3f9bba04cab9e220063029f24f8c4cad067` (documentation-only checkpoint; application source head remains `3f83354cba4d3fe3d5f479da2e742231f5d04814`).
- **Exact-head CI:** [run #51988338052](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51988338052) — SUCCESS on the current `test` head; TypeScript/ESLint, full Vitest suite, and production build passed (3,838 passed, 6 skipped).
- **develop:** unchanged at `f76726d76528b5dda0e238c78be7c160a4aee679`.
- **PR #160:** open, unmerged; **issue #150:** open. PR #161 remains a draft tenant-inventory document, not accepted as an exhaustive inventory.
- **Exact-head CI:** [run #51986987284](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/51986987284) SUCCESS on the exact source head. TypeScript, ESLint, production build and complete Vitest suite passed. Suite: **3,838 passed, 6 skipped; 227 test files passed, 2 skipped**. Disposable workspace-seat/audit-chain migration apply/rollback fixture and isolated HTTP integration DB preparation passed.
- **Tenant/resource fixes newly verified on test:** deal PATCH parent scoping; lead-reminder child ID binding; owner-only reply-meeting orchestration; active-workspace linked-resource guard in meeting CRM sync; owner-scoped notification PATCH/DELETE/read/archive mutations and race-denial side-effect suppression. See the exact tests listed in the current Phase 1 ledger and requirements traceability.
- **P0-1 is still PARTIAL.** The audit has not classified every workspace-owned route/service/cache/file/key/report/workflow/memory path. The 594-route API tree and 228 name-filtered candidates remain a review workload; the candidate count is not a vulnerability count.
- **Unresolved policy decision:** the draft tenant inventory has contradictory lead-export ownership wording (resource table permits optional workspace scope; detailed note says owner-only). Export behavior has not been changed pending owner clarification.
- **Independent review:** pending. The latest PR review service response reported the Codex usage limit; earlier resolved review threads predate this final source head.
- **Phase 1 remains IN PROGRESS / NOT COMPLETE.** P0-2 audit-chain/transactional work has not started. Phase 2–10 remain NOT STARTED.
- **Operational limitations:** local Mac checkout/status/tests, real two-account browser acceptance, live invitation delivery, live payment/provider reconciliation, PostgreSQL concurrency, production migration/restore and production operation are NOT VERIFIED. This checkpoint is GitHub-only; no local checkout, database, environment file, secret, real email, payment or production resource was accessed or modified.

---

## Owner-locked execution rule — 2026-12-26

The final owner-approved execution rule is now canonical at [docs/product/FINAL-EXECUTION-RULE.md](docs/product/FINAL-EXECUTION-RULE.md). Root `AGENTS.md` Part I §§48–49 makes it mandatory before every AcquisitionOS action and before any file/code change. The full pre-action read includes AGENTS, final rule, phase ledger, master requirements, traceability, current-state and codebase manifests, current phase issue, and current PR/CI state.

The required phase sequence is strictly #150 → #151 → #152 → #153 → #154 → #155 → #156 → #157 → #158 → #159. No phase may start before the previous phase is accepted with all criteria met and exact-head CI green. Assistant-added scope, requirements, interpretations, refactors, or product decisions are not authorized; ambiguity means stop and ask.

The exact Phase 1 priority list is recorded in the canonical rule and phase ledger. Phase 1 remains IN PROGRESS / NOT COMPLETE. Phases 2–10 remain NOT STARTED. This governance update does not authorize merge or Phase 2.

## Phase 1 GitHub checkpoint — 2026-12-15 (exact test branch head)

- Branch: `test`; exact head: `36c2df30357694388996cebaeeef78fd024821e1`.
- PR: #160 → `develop`, OPEN and DRAFT; intentionally not merged.
- Exact-head CI: [run #49294198020](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/49294198020) PASSED on this SHA. All three jobs succeeded: TypeScript + ESLint, complete Vitest unit/integration suite (including workspace-seat migration apply/rollback fixture and isolated HTTP integration database preparation), and production build.
- Verified tenant fixes accumulated on this exact head: messaging channel aggregates scoped by authenticated lead ownership/workspace; benchmark explicit/implicit workspace resolution requires persisted active membership; settings dashboard returns the roster/invitations only to an active member and scopes to active same-org members.
- Existing controls retained: creator-owned organization creation; transactional seat/invitation lifecycle; recipient bearer-token non-disclosure; expected invitation acceptance 4xx mapping; central `getAuthUser()` revalidates active persisted workspace membership on every session-authenticated request and sources workspace role from membership.
- New audit work: PR #161 adds a documented resource-ownership inventory on `feat/phase1-tenant-audit-hardening` (draft, targets `test`; not merged). It records the current source baseline and unclosed route/policy work. See [PR #161](https://github.com/Hugs-4-Bugs/AQ-OS/pull/161).
- CI scope is automated tests/build only. It does NOT prove live email delivery, real two-account browser flows, production restore, PostgreSQL concurrency, payment-provider reconciliation, or real provider inference.
- Phase 1 status: **IN PROGRESS / NOT COMPLETE**. Phase 2: **NOT STARTED**.
- Outstanding acceptance: exhaustive tenant isolation across all workspace-owned APIs/resources and direct service entry points; audit completeness/atomicity and multi-process behavior; explicit owner-transfer/last-owner policy; production-like migration/restore rehearsal; PostgreSQL concurrency; live Stripe/Razorpay webhook/subscription reconciliation where required; real recipient email and two-account browser acceptance; final docs/traceability review.
- GitHub collaboration: repository Discussions are disabled. Use PR #160 and issue #150 for decisions/evidence unless an authorized owner enables Discussions.
- No local Mac checkout, local DB, .env/secrets, live email, payments or production system was accessed or modified. Local testing remains deferred until code-level Phase 1 work is complete.

# ACQUISITIONOS_CURRENT_STATE.md — Historical Local-Workspace Checkpoint + GitHub Audit

# ACQUISITIONOS_CURRENT_STATE.md — Historical Local-Workspace Checkpoint + GitHub Audit

## Latest GitHub-only status update — 2026-12-10 (post-merge)

Scope: GitHub branch/PR/CI metadata and repository files only. The user's Mac working tree, database, local .env and running application were not accessed or changed.

- PR #140 was merged into develop via squash commit 684339e3d60d4f05b03143f2b8d5d9ce1c60eeae. Exact-head CI run 48278339147 passed unit/integration tests, TypeScript/lint, production build and GitGuardian. Live provider concurrency (Phase E), live graph/synthesis (Phase F) and signed-in two-user browser verification (Phase G) remain pending by explicit owner acceptance for local testing.
- PR #145 was merged into develop via squash commit 017e7d45c4f2cb4e10349baf1f881c10d0e9aa0a. Its canonical product/AI requirements and agent operating contract are now on develop; issue #144 is closed.
- PR #143's old branch conflicted with #140 and was closed as superseded. Its observability/resource changes and corrected memory-alert test were ported forward while preserving #140's credential isolation into PR #146; merged at 96719caff4659074d84fd5eaa6feb7a7313c2b35. Exact-head CI run 48471192179 passed (3,668 passed, 6 skipped; TS/lint/build/GitGuardian passed). Representative heavy-operation load test remains pending.
- No database/schema changes, database writes/deletes, .env changes, secret changes, paid provider calls, real outreach or payments were performed in these GitHub operations.
- PR #147 merged this documentation/status refresh into develop at 686db3304169d5b727ebd12de3c15087caf3872a. Exact-head CI run 48472136962 passed: 3,668 tests passed, 6 skipped across 190 passing test files and 2 skipped; TypeScript/ESLint, production build and GitGuardian passed. Codex code review reported no major issues on head 2d56c87eaeafe5bb0ac9d9a4fdb59c017478f6a5.
- No separate security-review receipt was recorded; GitGuardian CI passed. This was a documentation-only PR.
- Current develop SHA at this snapshot: 686db3304169d5b727ebd12de3c15087caf3872a.

## Historical GitHub Repository Audit Addendum (superseded snapshot)

> The detailed audit snapshot immediately below is retained as historical evidence from its original baseline. Its point-in-time PR states and commit references are superseded by the latest GitHub-only status update above; do not use those old states as current. The October 4 local-workspace checkpoint below remains historical and must not be overwritten.


> Audit scope: GitHub repository metadata and selected source/document files only. The user's Mac, local working tree, database, environment files and local Graphify executable were NOT inspected. This addendum is not a local-workspace checkpoint and must not be used to claim workspace parity.

| Field | Value |
|---|---|
| Audit date | 2026-12-10 |
| Repository | Hugs-4-Bugs/AQ-OS |
| Audited branch | develop |
| Audited commit | b4fa0f17cda7ee626e3cc93342adc4b9bf955a19 |
| Main branch metadata snapshot | 30926c31cccbfb82bc0d047948f69c1e40221908 |
| User local workspace | NOT VERIFIED |
| Local database / .env | Not accessed or modified |
| Native GitHub Discussions | Disabled in repository settings |

## Verified repository findings

1. Root AGENTS.md contains 42 sections in the audited base. The safety contract protects lead discovery, personal context, Business Profiles, Discover campaign/context overrides, Pro/Elite workflow automation and phone-profile validation.
2. Existing product vision, feature roadmap, pricing strategy, feature list, product overview and personas exist. Several core product documents were last reviewed 2026-09-09 and require reconciliation with current source and roadmap state.
3. AI source modules exist for provider integration, model catalog/discovery, orchestration, agent runtime, tools, evidence, synthesis, prompt management and memory.
4. Two distinct memory services exist: agent-scoped Prisma-backed AgentMemory (agent-memory-service.ts) and a separate process-local cache-based general memory service (memory-service.ts). They are not one complete durable memory system.
5. Graphify skill, vendored wheel, dependency pins, reinstall script and generated graph artifacts exist. The committed graph report is dated 2026-10-19 and identifies source commit b1eb92e0; it is stale against audited develop commit b4fa0f17cda7ee626e3cc93342adc4b9bf955a19. No local executable verification was possible.
6. PR #140 is open and targets develop. Its head is 8e48422906be9abe56e93bc829bf925656de701c. CI run #181 (48278339147) passed on that head. Live Ollama inference and two-user authenticated browser verification remain pending.
7. PR #143 is open and targets develop. Its head is 99046a5a5b187a5bf9f3da07e6e92fbde897dc74. Its latest known CI run (48252149761) failed; load testing and retention/backpressure decisions remain pending.
8. P0 verification issue #139 and memory/log issue #141 remain open at audit time.

## Next verification actions

- Reconcile canonical product/AI requirements and status map in docs/product and docs/ai.
- Rebuild Graphify only in the verified current local checkout; validate .graphifyignore and tool version first.
- Complete PR #140 live local inference (E/F) and authenticated browser isolation checks (G).
- Fix PR #143 CI, then collect load-test measurements before declaring memory/log bounds complete.
- Re-run exact-head CI and update this document after material merges or verification changes.

---

> **HISTORICAL LOCAL-WORKSPACE CHECKPOINT:** the detailed implementation record below was generated 2026-10-04. It must not be treated as current local-workspace evidence. The 2026-12-10 GitHub-only audit addendum at the top records a newer repository snapshot but does NOT verify the user's Mac or any local working tree. Preserve this historical record; do not use it to recreate missing code.

| Field | Value |
|---|---|
| Generated (UTC) | 2026-10-04 |
| Workspace path | `/home/z/my-project` |
| Git branch | `main` |
| HEAD at checkpoint | `9895a0056e7997295c6a3842459f8424c52f4519` (platform auto-commit `3fb6a37f-0ed8-404c-902f-206e5f382428`, 2026-10-04 01:15:08 UTC) |
| Prior recorded HEAD | `98aa357c57fa031f6d7f3cb93f21f716293f3806` (superseded — workspace moved FORWARD, not back) |
| Working tree at checkpoint | Clean except `AGENTS.md` extended from 20-section to 42-section contract by current agent session |
| Implementation milestone | Forward-only merge: user personal context + discover context/campaign selector + lead-detail shell-bounded portal fix (all verified by tests) |

## 1. Current Implementation State

- **PART 1A (Pro+Elite AI workflow creation) — IMPLEMENTED & COMMITTED** in HEAD
  `9895a00`. Backend gate `src/app/api/workflows/ai-generate/route.ts` uses
  `hasFeatureAccess(userPlan, 'workflow_access')` (server-side source of truth);
  entitlement table in `src/lib/entitlement-service.ts` grants `workflow_access` to
  **pro** and **elite** (`enabled: true`, unlimited), denies free/starter. UI gate in
  `src/components/dashboard/workflows-tab.tsx` reads the same key via
  `useSubscriptionStore.hasFeatureAccess('workflow_access')`. 5-credit cost with
  refund-on-AI-failure preserved. Manual workflow creation
  (`src/app/api/workflows/route.ts`) checks the same `workflow_access` key.
- **PART 1B (Phone profile) — IMPLEMENTED & COMMITTED** in HEAD `9895a00`.
  `src/lib/phone.ts` (453 lines): 241-entry country calling-code table
  (`COUNTRY_CALLING_CODES`), `MAX_LOCAL_PHONE_DIGITS = 10`, digits-only enforcement,
  pasted-country-code stripping (`filterNationalInput`), longest-prefix dial extraction,
  legacy-value parsing (`parseStoredPhone`) that never throws, shared
  `validateSubmittedPhone` used by BOTH client (`settings-shell.tsx`) and server
  (`src/app/api/settings/profile/route.ts` — round-trip preserved legacy values are
  accepted verbatim; new/edited values must pass full validation).
- **AGENTS.md — CREATED AND EXTENDED**: originally committed at HEAD `9895a00` with 20
  sections; current session extended it forward-only to the complete 42-section / 7-part
  safety contract (codebase preservation, reset detection, manifests, protected feature
  catalog, operational safety, testing, debugging, verification protocols, commandments).
- **Master bug-fix audit work** (22 files, +858/−305, 2 additive DB columns, 30 regression
  tests, 5 E2E) from the previous session is present in earlier commits and intact.

## 2. Current Feature Set (verified by direct file inspection, 2026-10-04)

| Feature | State | Exact implementation anchors |
|---|---|---|
| Lead Discovery (Discover tab) | EXISTS | `src/components/dashboard/discover-tab.tsx` (1529 ln) → POST `/api/leads/discover`, polls `/api/leads/discover/status/[jobId]`; service `src/lib/lead-discovery-service.ts` (1799 ln); intent parse `/api/discovery/parse-intent`; sources `/api/discovery/sources` |
| Discovery credit safety | EXISTS | idempotent `deductCredits({idempotencyKey: \`${jobId}:lead:${imported}\`})` (service ~L549), refund on failed import (~L632), `checkDuplicate` + `mergeFillDuplicate` dedup, max 3 concurrent jobs |
| Discovery resume-on-remount | **NOT IMPLEMENTED** | server job continues server-side; UI does not re-attach on remount (observation, not a defect to silently patch) |
| User preference / personal business context | **WAS NOT FOUND** → merged forward this session (see row below; previous impl unrecoverable from workspace/git/artifacts, rebuilt per explicit PART 18 authorization) | see updated row below |
| Discover context/campaign selector | **WAS NOT FOUND** → merged forward this session (see row below) | see updated row below |
| Business Profiles | PARTIAL | single-user "Offer Profile" (`/api/prospecting/offer-profile` → `UserSettings.servicesOffered`, UI `offer-profile-settings.tsx`); no multi-profile entity. Do NOT collapse with user-context (§13) |
| Workflow automation engine | EXISTS | models `WorkflowDefinition/Step/Execution/Log/Template`; libs `workflow-engine.ts`, `workflow-executor.ts`, `workflow-triggers.ts` (scheduled check L250-283), `workflow-actions.ts`, `workflow-credits.ts`, `workflow-service.ts`, `workflow-templates.ts`; 26 route files under `/api/workflows/*` incl. executions pause/resume/retry/replay/cancel, dead-letter, webhook, trigger |
| AI workflow creation entitlement | EXISTS (Pro+Elite) | `workflow_access` feature key; see §1 above; tests `tests/integration/workflow-ai-generate-entitlement.test.ts` |
| Phone profile | EXISTS | see §1 above; tests `src/__tests__/lib/phone.test.ts` |
| User preference / personal business context (Settings → My Context) | EXISTS (merged forward this session — previous impl unrecoverable, rebuilt per explicit authorization) | `src/lib/personal-context.ts` (shared AI helpers), `src/app/api/settings/personal-context/route.ts` (GET/PUT), `src/components/dashboard/personal-context-settings.tsx` + settings-shell "context" section; AI integration: `src/lib/ai/outreach-generator.ts` (loadSenderProfile + user message), `src/app/api/workflows/ai-generate/route.ts`, `src/app/api/leads/[id]/analyze/route.ts`, `src/lib/prospecting/pipeline-steps.ts` (runStepMatch). Schema: `UserSettings.personalContext` (additive nullable) |
| Discover context/campaign selector | EXISTS (merged forward this session — previous impl unrecoverable, rebuilt per explicit authorization) | Discover tab selector (Both search modes, None/business/campaign options, localStorage persistence `acquisitionos_discovery_context`); server: `/api/leads/discover` body.context (campaign ownership verified, instructions merged into requirements, campaign targeting fills EMPTY fields only); `DiscoveryParams.context` + `DiscoveryJob.contextJson` persisted for explainability |
| Billing/credits | EXISTS | `src/lib/credit-service.ts` with idempotency-key ledger; plan entitlements `src/lib/entitlement-service.ts`; gates `src/lib/plan-gates.ts` (`withFeature` used by export route) |

## 3. Architecture Decisions In Force

- Single entitlement system: `src/lib/entitlement-service.ts` is the server source of
  truth; client mirrors via `useSubscriptionStore.hasFeatureAccess()`. No second
  permission system may be created.
- Next.js 15 App Router (`src/app/`), shadcn/ui primitives (`src/components/ui/`),
  Prisma + SQLite (`db/custom.db` — LIVE; never reset; additive-only schema changes,
  forward-only migrations).
- Tests: vitest, jsdom, fully mocked Prisma (`tests/helpers/mock-db.ts`); integration
  tests never hit the real DB, real credits, real AI, or real outreach.
- Plan naming currently in code: free / starter / pro / elite (files may still contain
  legacy "Free Lite"/"Standard" labels — rename is Task D scope, not yet applied).

## 4. Test Status (latest verified run — evidence recorded 2026-10-04)

PASSED (scoped to all changed/merged code — 13 files, **206/206**):

- `src/__tests__/lib/phone.test.ts` — **25/25**
- `src/__tests__/lib/personal-context.test.ts` — **15/15** (NEW)
- `src/__tests__/components/lead-detail-portal.test.tsx` — **3/3** (NEW — regression:
  dialog must render inside `[data-app-content-region]`, never body-portal)
- `tests/integration/personal-context-route.test.ts` — **10/10** (NEW)
- `tests/integration/discovery-context.test.ts` — **11/11** (NEW — ownership,
  merge, none-passthrough, hard-criteria enforcement on merged text)
- `tests/integration/workflow-ai-generate-entitlement.test.ts` — **5/5**
- `tests/unit/workflows.test.ts` — **38/38** · `tests/integration/workflows-integration.test.ts` — **14/14**
- `tests/unit/discovery-hard-criteria.test.ts`, `discovery-volume-persistence.test.ts`,
  `verification.test.ts` — **56/56** combined
- `tests/unit/outreach-signature.test.ts`, `outreach-prompt-signature.test.ts` — **15/15**

PRE-EXISTING FAILURES (verified UNRELATED to PART 1A/1B — reported, not hidden):

- `src/__tests__/api/health-credits-routes.test.ts` — 8 failures (health structure,
  smtp/google env-dependent fields, admin 503-vs-403)
- `src/__tests__/api/auth-routes.test.ts` — 3 failures (auth-config env-dependent
  fields: smtpConfigured/devMode/structure)

Evidence of unrelatedness: HEAD `9895a00` touched 0 files under `src/app/api/health/`
or `src/app/api/auth/`; the failing tests import only `@/lib/db`, `@/lib/auth`,
`next/server` (none changed by PART 1A/1B); root cause is sandbox environment (missing
SMTP_HOST / GOOGLE_CLIENT_ID). Future agents must re-run scoped tests after changes
(AGENTS.md §30) and update this section.

## 5. Explicit Statement

**This file describes the latest known AcquisitionOS codebase state as of the timestamp
above. The current workspace is expected to match or exceed this state. If the workspace
contains LESS than this state, it is stale/rolled back — STOP and report per AGENTS.md §4
and §38.**

---

## UPDATE 2026-10-04 — Product Requirements Audit + Forward Implementation (latest)

Forward-only implementation on top of the verified codebase (no rollback, no reset; additive schema only).

### Implemented this session
1. **Credit idempotency FIXED (critical)** — `credit-service.ts` wrote ledger rows under the plain action while the pre-check queried `${action}_idempotent_${key}` (dead-code idempotency → double-charge on replay). Now the write uses the composite label; refunds accept an `idempotencyKey` too. Write-path regression tests added (the old tests only mocked the read side).
2. **Discovery resume-on-navigation** — `src/lib/discovery-resume.ts` + mount re-attach in `discover-tab.tsx` (restores the most recent pending/running job from the persisted snapshot WITHOUT re-POSTing); status-poll failure cutoff (5); `recentlyDiscovered` filter fixed (`stage === 'discovered'`).
3. **Assistant durable history** — `src/lib/assistant-conversation-store.ts` (localStorage, capped, defensive) + restore-on-mount + persist-on-change in `assistant-tab.tsx`; regenerate double-fire guard; history popover now loads real persisted conversations (was a dead-end toast).
4. **Business Profiles end-to-end (NEW)** — additive `BusinessProfile` model; `business_profiles` entitlement (free=1, starter=1, pro=3, elite=7 ACTIVE) enforced server-side in POST/PUT; `/api/business-profiles` + `/[id]` CRUD with strict ownership; Settings → Business Profiles UI (create/edit/archive/delete); Discover context selector gains profile options; `POST /api/workflows` accepts an ownership-verified `profileId` (one workflow ↔ one profile).
5. **Workflow scheduling wired (was broken/orphaned)** — `POST /api/cron/workflow-scheduler` (CRON_SECRET) runs `processScheduledTriggers()`; timezone-aware matching (default **Asia/Kolkata**, 08:00) with a 15-minute missed-job catch-up and per-LOCAL-day idempotency; stuck 'running' executions (>60m) and stuck discovery jobs (>2h) recovered as failed; `execute`/`duplicate` routes now enforce `workflow_access`; `requiresApproval` on WorkflowDefinition = send actions park DRAFTS + notify (human approval before send; approval-gated sends are not pre-charged); starter added to WORKFLOW/EXECUTION limits; effective-config snapshot stored on every execution (`triggerData.workflowSnapshot`).
6. **Signup EXACTLY 50** — explicit `credits/creditsMonthly: SIGNUP_REWARD_CREDITS(50)` at signup + `signup_reward` ledger row (auditable, retry-safe); the +25 onboarding bonus future award removed (historical rows untouched); "+25 bonus" badge removed.
7. **Personal context in 4 more AI paths** — workflow `ai_outreach` nodes, autonomous outreach-sender, `/api/leads/[id]/outreach`, `/api/sales-assistant` (proposals + coach/assistant prompts).
8. **Honesty/anti-fabrication** — binding evidence rules added to legacy `lead-analysis` v2, gap-analysis prompts, outreach-generation reply-rate field ("impact cannot be reliably quantified…" path).
9. **Research hardening** — robots.txt compliance in `website-fetch` (per-origin cache; disallowed paths skipped); SSRF-guarded+robots-checked crawling; untrusted website text and inbound email content sanitized before prompts.
10. **Phone validation on lead create** — `/api/leads` POST validates `phone`/`whatsapp` (digits-only ≤10 local digits; formatting tolerated).
11. **Security** — `/api/gmail/send` verifies lead ownership before thread association; sequence AI-generated sends default to DRAFT + notification unless autonomy mode is explicitly 'autonomous'; AI no longer auto-marks leads `closed_lost` (forward-progression only).
12. **batch-research repaired** — rewritten against the real architecture (additive `ResearchJob` model; no phantom `researchJob`/`lead.researchStatus`; 2-arg `startProspectPipeline`; pipeline's own `PIPELINE_CREDIT_COST` used for the gate).

### Schema (additive only)
- `BusinessProfile` model (+User relation, @@index([userId,status]))
- `ResearchJob` model (+User relation)
- `WorkflowDefinition.requiresApproval Boolean @default(false)`, `WorkflowDefinition.profileId String?` (+relation)
- Applied via `prisma db push` — "in sync", no data loss; `prisma generate` OK.

### Tests (this session)
- New: credit write-path regression (3), discovery-resume (11), assistant store (8), business-profiles integration (13), workflow schedule timezone/catch-up (16). Existing suites re-run: workflows 38+14+5+19 pass; personal-context 25 pass; discovery-context 11 pass; phone 25 pass.
- Full suite: 1227 passed / 28 failed — ALL 28 pre-existing (broken harness imports in onboarding e2e, stale subscription-store assertions, env-dependent SMTP/health/auth-config tests, api-key/jwt pre-existing). Previously-failing signup credits test now passes.

### Known limitations (disclosed)
- `src/lib/prospecting/strategy.ts` is a non-compiling orphan (zero importers; its STEP 3b role is implemented inline in pipeline-steps.ts) — needs a removal decision (no silent cleanup per AGENTS.md §33).
- Workflows UI schedule input remains a raw cron string (server defaults to Asia/Kolkata; no UI timezone picker yet).
- Selector choice persists client-side (localStorage); discovery effective context IS persisted server-side on DiscoveryJob.contextJson.
- Two parallel workflow engines remain (engine vs executor) — drift risk documented; not merged (risk control).
- Remote git backup (safety branch `acquisitionos-current-state-2026-10-04` @ f0ee0a2) is armed locally but push blocked by missing GitHub credentials.


---

## GitHub implementation update — Phase 1 first slice (2026-12-10)

- Implementation branch: `test`, created from `develop` SHA `f76726d76528b5dda0e238c78be7c160a4aee679`.
- Existing `feat/acquisitionos-platform-hardening` remains untouched and separate.
- Non-negotiable GitHub-first, single-checkout branch/test/merge/deploy workflow is recorded in `AGENTS.md` §47 and `docs/engineering/DEVELOPMENT-WORKFLOW.md`.
- Phase tracking issues created: #150–#159 (one per roadmap phase).
- Phase 1 source changes on `test`: additive workspace seat fields and membership lifecycle status; migration backfills existing seat usage; plan-derived initial seat limits on both organization creation routes; atomic seat reservation for invite creation; reservation claim on acceptance; release on expiry/revocation/member deactivation; status transitions; conditional user workspace claim; invitation-list token redaction; active workspace seat usage now includes pending invites.
- Regression test added for safe invitation serialization: `tests/unit/workspace-invitation-presenter.test.ts`.
- No local Mac files, database, .env, runtime scheduler DB, or bytecode were changed by GitHub operations.
- Verification state: **source committed on test; tests not executed; migration not applied locally; GitHub Actions run not yet present for current head; Phase 1 not complete**.
- Known remaining Phase 1 work: inspect every org/team/invite API path for policy consistency; add transaction/integration tests for seat races and membership transitions; reconcile workspace subscription ownership and downgrade semantics; audit all workspace-scoped resources and data export/deletion; run local migration/tests and exact-head CI.



### Latest Phase 1 checkpoint
- Current `test` head after follow-up hardening and manifest update: `a8158159dc96ff9e09f09ef2dd9a71383bb08139`.
- The immediately preceding implementation source head was `64ac3041695ad2a0a859394e8af03b483ef0c652`.
- No Actions run is associated with the latest head yet. The safe invitation presenter test is added but not executed.
- Phase 1 remains **IN PROGRESS / NOT VERIFIED**. Do not pull this branch into the local Mac checkout until the user explicitly asks for the first local verification pass.


---

## UPDATE 2026-12-11 — Phase 1 workspace security and verification checkpoint

The historical sections above describe earlier product snapshots. For the current Phase 1 implementation, use the exact branch/head and evidence below rather than the older 2026-10-04 test summary.

### Current branch and verification

- Branch: `test`
- Exact source head: `563cc2d97e353ad11a3b4d3116a30d1cabb2693c`
- PR #160: draft, not merged: https://github.com/Hugs-4-Bugs/AQ-OS/pull/160
- Exact-head CI run #48722540627: **SUCCESS**: https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/48722540627
- Passed: TypeScript, ESLint, production build, complete Vitest suite, migration fixture apply/rollback, GitGuardian.
- Local Mac checkout and production database were not accessed or changed by the GitHub operations.

### Phase 1 implementation added or hardened

1. Active persisted membership is required for workspace/team reads.
2. Admin/owner membership is revalidated and conditionally written inside protected transactions to serialize against concurrent demotion/deactivation.
3. Invitation creation, revocation, role changes and member lifecycle mutations use transactional authorization.
4. Seat reservation is centralized in `src/lib/workspace-seat-service.ts`. The atomic update checks both the expected seat limit and current reservation count, rejecting stale reads after plan changes.
5. Workspace seat limits synchronize with the owner's effective subscription plan on payment activation, scheduled plan changes, trial expiry, refunds and subscription expiry. Existing active members and already-reserved invitations are grandfathered; new reservations/reactivations must fit the current cap.
6. Invitation bearer tokens are omitted from general API responses, including create, accept and role-change responses.
7. Legacy invitation creation accepts only `admin`, `member`, or `viewer`; acceptance rejects older invitations containing an invalid privileged role.
8. Owner and self-membership protections are rechecked inside member mutation transactions.
9. Actor-attributed audit events cover invitation creation, acceptance, resend, revocation, role changes, member updates and deactivation.

### Verification evidence

- `tests/integration/workspace-seat-and-tenant-isolation.test.ts` uses a unique temporary SQLite database and proves:
  - only one concurrent reservation consumes the final seat;
  - a stale seat-limit read cannot reserve after a downgrade;
  - an admin in Workspace B cannot authorize Workspace A.
- `scripts/verify-workspace-seat-migration.sh` applies the committed migration SQL to a disposable pre-migration fixture, verifies plan/seat backfills and tests reverse-schema rollback while preserving original rows.
- Full Vitest suite and all CI jobs passed on the exact source head above.

### Remaining Phase 1 blockers

- Full tenant isolation review across every workspace-scoped resource, API key, export, analytics and file route is not complete.
- Membership transition and seat-counter invariant coverage is not exhaustive.
- Audit events are emitted after mutations in several routes; atomic audit/business-transaction guarantees are not yet proven everywhere.
- Migration fixture success is not a production migration rehearsal or restore drill.
- SQLite concurrency tests do not prove PostgreSQL concurrency behavior.
- Local Mac branch checkout, local migration rehearsal and signed-in two-user browser verification remain pending.

**Phase 1 remains IN PROGRESS. Phase 2 must not start. PR #160 must not be merged until the remaining gates are explicitly accepted.**


## UPDATE 2026-12-13 — Phase 1 local-verification handoff

**Remote source branch:** `test`  
**Exact source head:** `27e4c2b19d4d6f5c666beb248bad807798323009`  
**PR:** #160, open/draft, `test` → `develop`, not merged.  
**Exact-head CI:** run #49080171301 passed TypeScript/lint, complete unit/integration suite, production build and GitGuardian.

### Implementation included at this checkpoint

- Persisted active workspace membership guards for workspace reads and active owner/admin transactional guards for protected writes.
- Branding and white-label writes pass the same transaction client used by authorization; reads require active membership.
- Owner/self-management protection; membership transitions use a conditional old-state claim and couple seat accounting and the user's `orgId` pointer in one transaction.
- Atomic seat reservation, invariant-checked release, owner-plan seat-cap synchronization and grandfathering policy for existing users/invitations.
- Invitation recipient email/verification guard, safe invitation response projection, legacy role allowlist, pending-only revoke/role changes and expiry-seat cleanup.
- Team leaderboard/workload endpoints use active workspace membership and active member sets.
- Audit events added for reviewed invitation/member lifecycle paths and legacy organization/invitation creation paths.
- Unit and real-SQLite integration coverage for seat races, workspace admin isolation, settings authorization, invitation state races and member transitions.

### Not complete / must not be represented as production-ready

- Full tenant isolation across every workspace-owned resource/API, including API keys, analytics, exports, files and all remaining org-scoped queries.
- Audit completeness and atomicity: several events are still written after the business transaction through a best-effort writer.
- Explicit owner-transfer and last-owner invariant policy/tests.
- Operational migration/restore rehearsal against a backed-up local/staging copy; CI migration fixture is not a production rehearsal.
- PostgreSQL concurrency behavior; current real DB integration uses SQLite.
- Live Stripe/Razorpay webhook and subscription reconciliation verification.
- Local Mac migration/app startup and signed-in two-user browser verification.

**Phase 1 remains IN PROGRESS. Phase 2 remains NOT STARTED.** Use a separate local branch tracking `origin/test` for the first local verification pass. Do not merge PR #160 into develop yet, do not reset/clean the repository, and do not pop the existing stashes.


## 2026-12-13 — Phase 1 invitation-flow forward implementation

Latest GitHub implementation checkpoint on `test`: `1ddaea628fe3edd2ad7ea4219f0f3829d38e391e` (documentation updates follow this source checkpoint).

- Added `src/lib/workspace-invitation-email.ts`, using the existing `src/lib/email.ts` Resend → SMTP provider chain and `getAppUrl()`; recipient-only invitation email includes the existing `/invite/accept?token=...` URL. Dynamic HTML content is escaped. The token/link is not logged or returned by the delivery helper.
- Updated `sendInviteEmail()` to load organization/inviter context and call the real email service. Provider failure is returned as `sent: false`; callers do not claim successful delivery.
- All three invitation creation endpoints (`/api/team`, `/api/settings/team/invite`, `/api/settings/org/invites`) now dispatch the invitation email. They preserve HTTP 201 for the already-created invitation and include `emailSent` so clients can distinguish creation from delivery. Resend reports provider failure as HTTP 502.
- Centralized email normalization in `invitation-recipient-guard.ts`. Member and pending-invite duplicate checks compare normalized values inside seat-reservation transactions, including legacy mixed-case rows.
- Added `src/lib/invitation-http-error.ts` so expected invitation acceptance rejections map to client errors while unknown infrastructure errors remain server errors.
- Added unit tests for email delivery and escaping, email normalization, transactional duplicate checks, and HTTP error mapping.
- Exact-head CI run #49144393514 was pending at this checkpoint. Automated tests, typecheck/lint, build, and CI are therefore **PENDING**, not passed. No live email, production, or local Mac verification was performed.
- Phase 1 remains **IN PROGRESS / NOT COMPLETE**. PR #160 remains unmerged. Existing tenant-isolation, audit atomicity, owner-transfer, migration/restore, PostgreSQL, live billing and local browser gates remain open.


## Latest GitHub-only checkpoint — 2026-12-14 03:03 UTC

- Canonical implementation branch: test; exact head: 4b478fcad62885e56189620e123dbf4c61013ae1.
- PR #160 remains open and unmerged, targeting develop.
- Exact-head CI run #49202154702 passed all three jobs: complete Vitest suite (including isolated HTTP integration DB preparation and workspace-seat migration apply/rollback checks), TypeScript/ESLint, and production build.
- Invitation API contract coverage was expanded in tests/integration/workspace-invitation-lifecycle.test.ts; tests use mocked Prisma/service dependencies per AGENTS.md and do not prove live email or real-database behavior.
- Three prior inline review findings (email delivery, normalized membership matching, expected acceptance 4xx mapping) are fixed in the current source and their review threads were resolved after exact-head CI passed.
- Phase 1 remains IN PROGRESS — NOT COMPLETE. Full workspace-resource tenant isolation, audit completeness/atomicity, owner-transfer/last-owner policy, production migration/restore rehearsal, PostgreSQL concurrency, live billing webhooks, and local Mac/two-account browser verification remain outstanding.
- No local checkout, local database, environment file, production database, real email recipient, payment, or live provider was accessed or changed in this checkpoint.

This is a GitHub-only status checkpoint; it is not evidence of local workspace parity or production readiness.
