# AcquisitionOS Platform Hardening — Phased Roadmap

**Approved:** 2026-12-10  
**Implementation branch:** test  
**Baseline:** develop @ f76726d76528b5dda0e238c78be7c160a4aee679  
**Status:** Phase 0 baseline established; Phase 1 implementation in progress on `test`; no phase is complete until its exit criteria pass.

## Operating rules

- Implement only on GitHub branch `test`, created from the verified latest `develop` baseline.
- Use the single existing local AQ-OS checkout; no new clone, worktree, or copied project directory. Switch branches in that checkout only.
- Never delete/reset the database or overwrite local uncommitted work. Use additive, reversible migrations and disposable test fixtures.
- User switches the single local checkout to `test`, pulls the exact PR head, and runs local verification. Merge to `develop` only after exact-head CI, code/security review, local verification and explicit user approval. Run full CI on `develop`; merge `develop` to `main` only after separate approval; deploy only after explicit release approval.
- Preserve `feat/acquisitionos-platform-hardening` as an independent documentation branch; do not merge or rewrite it.
- No new provider accounts, API keys, paid API calls, model downloads or third-party installations without explicit approval. Prefer already-configured adapters and credentials.
- Every phase updates source, tests, docs, traceability and manifest. Report Implemented / Verified / Pending separately.
- Never commit `.env`, secrets, local databases, runtime scheduler files, logs, caches, build output or bytecode.

## Phase 0 — Baseline and evidence inventory
**Priority:** P0
**Goal:** Establish a safe and accurate inventory before editing behavior.
- Verify branch ancestry, develop SHA, tree, clean/dirty state and local workspace parity without destructive Git commands.
- Inventory every product surface, API route, service, model, schema, provider, test, workflow and admin permission.
- Build requirement-to-code-to-test-to-evidence matrix; identify duplicate engines and conflicting sources of truth.
- Snapshot schema/migrations and preserve user DB. Identify secrets/credentials only by presence/status, never print values.
**Exit:** signed-off inventory, risk register, test baseline and no unresolved workspace/data safety issue.

## Phase 1 — Multi-tenant foundations, RBAC and seats
**Priority:** P0
**Implementation status (2026-12-10):** First code slice committed on `test`; additive schema/migration and invitation seat accounting are in progress. Local migration/test verification and workspace-subscription ownership remain pending.
- Define workspace/organization ownership and membership lifecycle.
- Enforce platform → workspace → resource → action/entitlement authorization server-side.
- Workspace subscription and transactional seat allocation; platform owner controls seat caps, workspace admin allocates seats.
- Invitation, accept, suspend, deactivate, seat release, concurrent invite and plan downgrade behavior.
- Audit activity by individual actor; workspace admin sees only own workspace; platform-level access remains policy-governed.
**Exit:** migration review, permission matrix, two-workspace isolation tests, seat race tests, audit and deletion/export tests.

## Phase 2 — Provider credential and usage control plane
**Priority:** P0
- Unified encrypted credential vault/resolver for BYOK and explicit opt-in managed credentials.
- Workspace/user ownership, credential health, rotation/revocation, no secret logging, budget/credit estimates and usage attribution.
- No silent switch of credential owner or provider. Fail closed when configured credential is invalid.
- Resolve the existing global process.env per-user credential mutation risk; all execution config request-scoped.
**Exit:** concurrency tests proving no cross-tenant key bleed, secret scanning, resolver matrix, audit and failure tests.

## Phase 3 — Apollo-first discovery and MillionVerifier contact quality
**Priority:** P0
- Add Apollo as first-priority source in registry, resolver, settings and discovery execution.
- Implement supported Apollo search/enrichment separately; respect API/plan credits, rate limits, permissions and source attribution.
- Deduplication, conflict preservation, field-level provenance and enrichment budget controls.
- Add MillionVerifier adapter and real-time/bulk workflows only where needed; BYOK/managed modes; cache/dedupe/TTL and status mapping.
- Gate outreach on email validity/risk, suppression and consent policy; verification never substitutes for consent.
**Exit:** contract/integration tests, mocked provider tests, authorized sandbox/live test if credentials and budget explicitly available, data quality benchmark and failure/credit tests.

## Phase 4 — Razorpay-first billing and subscription integrity
**Priority:** P0
- Formal gateway selection: Razorpay for India/INR; Stripe secondary only where eligible and selected before order creation.
- Persist provider/order/currency/amount; unified plan/credit ledger.
- Webhook signature, replay protection, idempotency, reconciliation, refunds, failed/pending states and duplicate event races.
- Ensure entitlements never depend on browser callback alone.
**Exit:** gateway matrix, sandbox end-to-end tests, webhook replay/idempotency suite, reconciliation and ledger invariants.

## Phase 5 — Skill-routed chatbot and support handoff
**Priority:** P0
- Inventory existing chatbot behavior; create versioned skill registry and safe tool schemas.
- Skill evaluations: in-scope, out-of-scope, ambiguity, prompt injection, authorization, sensitive and regression cases.
- Confidence/uncertainty routing; ask clarification when useful; escalate explicit human/out-of-scope/repeated failure/sensitive billing-account-security.
- Create ticket in existing support queue with summary and redacted diagnostics; least-privilege support agent access and audit.
**Exit:** ticket lifecycle, redaction tests, support RBAC, skill evaluation suite and real authenticated flow.

## Phase 6 — Parallel channels and AI pipeline proof
**Priority:** P0
- Validate existing role-aware parallel model calls, bounded concurrency, failure isolation, cancellation, idempotency, dependency waves and synthesis.
- Validate correct provider/model routing and request-scoped credentials.
- Real concurrent requests through an already-configured provider only with explicit user approval and cost cap.
- Exercise an authenticated product workflow end-to-end, with persisted intermediate outputs, synthesis, tenant/credit controls and trace.
- Preserve partial success, disagreement and retry evidence.
**Exit:** four-layer evidence report. If live credentials/authorization unavailable, layers 3/4 remain pending; no false completion.

## Phase 7 — Product-wide data quality and provenance
**Priority:** P0
Cover every output-producing surface:
- Lead discovery, enrichment, scoring and opportunity reports.
- Contact find, email/phone, validation and suppression.
- Sales coach, chatbot, competitor intelligence and company/website analysis.
- AI pipeline, normal workflows and autopilot.
- Import/export (CSV/XLSX/JSON), reports, dashboards and analytics.
For each: labelled fixtures, schemas, field-level provenance, freshness, duplicate/conflict policy, deterministic validators, unsupported-claim/hallucination checks, injection defenses, authorization, round-trip fidelity, formula injection, partial failures and audit/retention.
**Exit:** per-feature quality scorecard with measurable metrics, known limitations and regression thresholds.

## Phase 8 — Abuse prevention and fair access
**Priority:** P1
- Signup/account/email/IP/network-prefix velocity and reputation signals with privacy minimization.
- Disposable email detection and verification, step-up challenges, progressive cooldowns and trial/credit/outreach restrictions.
- Shared NAT/Wi-Fi/hostel/office test cases; avoid blanket bans. Expiring restrictions, appeals and support review.
- Align IP/device signal retention and access with DPDP/legal policy.
**Exit:** false-positive review, shared-IP fairness suite, abuse efficacy metrics, retention/access audit.

## Phase 9 — Autopilot safety and workflow reliability
**Priority:** P1
- Approval policies by action type; scoped grants; spend/credit and volume ceilings; suppression checks.
- Kill switch, pause/resume, idempotency, retry budgets, audit log and rollback/compensation where possible.
- Verify normal and autopilot workflow engines independently; document drift and decide consolidation only with migration plan.
**Exit:** scenario suite covering success, timeout, duplicate trigger, partial failure, revoked permission, budget exhausted and emergency stop.

## Phase 10 — Release readiness, legal and operations
**Priority:** P0
- Reconcile privacy, Terms, user agreement, DPA, DPDP, retention/deletion, data export and admin access.
- Security review, dependency/configuration review, backup/restore evidence, monitoring/alerts, incident runbooks and operational limits.
- Full regression CI and authenticated multi-user acceptance; local user verification on feature branch.
**Exit:** release checklist approved; feature branch merged to develop only with user authorization; main promotion separate.

## Cross-phase acceptance
Every requirement gets a traceability ID and status: **Implemented**, **Verified**, **Pending**, or **Blocked**. A passing mock test cannot prove a real provider integration. A successful API call cannot prove data quality. A UI role gate cannot prove server-side authorization. A single-user test cannot prove tenant isolation. Never claim a phase complete without its explicit exit criteria.
