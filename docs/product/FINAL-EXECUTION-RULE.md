# AcquisitionOS — Final Locked Execution Rule

**Owner instruction:** This is the user's final, binding execution requirement for AcquisitionOS. It is not an invitation to brainstorm, reinterpret, optimize, reorder, or add assistant-originated scope.

**Applies to:** every future AcquisitionOS task, project action, repository operation, documentation edit, configuration change, code change, test change, commit, PR, merge, and release action.

## 1. Mandatory read-before-action rule

Before doing any AcquisitionOS work, and **before changing even one character in any code or other project file**, the agent MUST:

1. Read the complete root `AGENTS.md`.
2. Read this complete `docs/product/FINAL-EXECUTION-RULE.md`.
3. Read `docs/product/PHASE-EXECUTION-LEDGER.md`.
4. Read `docs/product/MASTER-REQUIREMENTS.md` and `docs/product/REQUIREMENTS-TRACEABILITY.md`.
5. Read `ACQUISITIONOS_CURRENT_STATE.md` and `ACQUISITIONOS_CODEBASE_MANIFEST.json`.
6. Read the GitHub issue for the currently active phase in full, plus the current PR/review/CI state.
7. Verify the current `test` and `develop` heads and exact-head CI evidence before planning a change.

Do not rely on remembered summaries, old chat messages, a prior assistant response, or stale checkpoints in place of reading the current GitHub source. If any required document or issue cannot be read, STOP and report the blocker. Do not modify anything until the required reading is complete.

## 2. No assistant-added requirements or interpretation

The user-approved repository requirements, phase issues, and this rule are authoritative.

- Do exactly the specified work, in the specified order.
- Do not add features, scope, architecture, acceptance criteria, refactors, optimizations, or alternative product decisions based on assistant ideas.
- Do not omit, weaken, rewrite, or silently reinterpret a requirement.
- Do not change an approved behavior because another approach seems better.
- If requirements conflict, are ambiguous, or require a product decision not already recorded, STOP and ask the owner. Do not guess.
- The assistant must not substitute its own judgement for an explicit owner decision.

## 3. Mandatory ten-phase order

Execute the ten phases strictly one by one in the exact repository-defined sequence below. Phase N+1 MUST NOT start until Phase N is accepted as COMPLETE under its own acceptance criteria and exact-head CI gate.

| Phase | Scope (preserve exact repository scope) | Tracking issue | Initial state |
|---:|---|---:|---|
| 1 | Multi-tenant foundations, RBAC, seats | #150 | IN PROGRESS |
| 2 | Provider credential and usage control plane | #151 | NOT STARTED |
| 3 | Apollo-first discovery and MillionVerifier email quality | #152 | NOT STARTED |
| 4 | Razorpay-first billing and subscription integrity | #153 | NOT STARTED |
| 5 | Governed skill chatbot and support handoff | #154 | NOT STARTED |
| 6 | Parallel channels and authenticated AI pipeline proof | #155 | NOT STARTED |
| 7 | Product-wide data quality and provenance | #156 | NOT STARTED |
| 8 | Abuse prevention and shared-IP fairness | #157 | NOT STARTED |
| 9 | Autopilot safety and workflow reliability | #158 | NOT STARTED |
| 10 | Release, legal, security and operations readiness | #159 | NOT STARTED |

The full requirements and acceptance criteria for each phase are the corresponding GitHub issue #150 through #159 and the canonical product/AI requirements. This table does not replace those source documents.

## 4. Current Phase 1 final priority list

Complete the following Phase 1 work in this order. This is the user's approved priority list; do not reorder it or add assistant-originated items.

| Priority | Work | Required status |
|---|---|---|
| P0 | Complete tenant/resource authorization audit | Incomplete |
| P0 | Transactional audit logging and cross-instance consistency | Incomplete |
| P0 | Owner transfer and last-owner protection | Policy and implementation incomplete |
| P0 | PostgreSQL migration, concurrency and restore evidence | Pending |
| P0 | Two-account browser and real invitation acceptance | Pending |
| P1 | Live payment webhook reconciliation | Pending |
| P1 | Final independent code review and acceptance | Pending |

The 228 route candidates are an audit workload, not 228 confirmed vulnerabilities. Do not treat a candidate as a defect without source evidence. Preserve the intended personal-versus-workspace ownership rules and existing product behavior.

## 5. Phase exit and CI gate

A phase is complete only when every requirement and acceptance criterion in that phase's GitHub issue has been implemented and mapped to evidence; required tests and reviews have passed; required migration/operational evidence is present; and all required GitHub Actions jobs are green on the exact latest head.

Pending, skipped-required, cancelled, failed, unavailable, partial, or stale-head checks are not green. Mocks do not prove live integrations. Source inspection does not prove browser or production behavior. If a required gate cannot be completed, mark it BLOCKED and remain in the current phase.

Do not merge, promote, deploy, or start the next phase without the explicit approvals and release gates already specified in root `AGENTS.md` and `docs/engineering/DEVELOPMENT-WORKFLOW.md`.

## 6. Existing safety and preservation rules remain in force

This rule does not replace or weaken root `AGENTS.md`. All codebase-preservation, no-rollback, single-checkout, data/secret safety, protected-feature, API compatibility, migration, testing, review, local verification, and release rules in `AGENTS.md` remain mandatory.

## 7. Current recorded position

- Active phase: **Phase 1 — issue #150**.
- Phase 1 is **IN PROGRESS / NOT COMPLETE**.
- Phase 2 through Phase 10 are **NOT STARTED** and remain blocked by the sequential phase gate.
- Latest recorded `test` head at the time this rule was locked: `b5b43da61ebfd422e9caf685210c4f396d337bc9`.
- Exact-head CI run #49456644647 passed all three jobs on that SHA.
- CI success alone does not close the Phase 1 acceptance blockers.
- PR #160 remains open/draft/unmerged pending Phase 1 acceptance and owner approval.

Update this section only from newly verified GitHub evidence. Never preserve stale status as current.

---

## 8. Owner scope clarification — 2026-12-27 (functional-first, current scale)

The product owner has explicitly clarified that Phase 1 is to establish **functional, secure operation at the product's current scale**. Horizontal scaling is not a Phase 1 release prerequisite.

This dated owner clarification narrows only the scale-specific evidence in the original Phase 1 priority list. It does not reorder the remaining Phase 1 work, waive functional security or data-integrity requirements, or authorize Phase 2 before Phase 1 is accepted.

### Delivery priority — explicit client requirements before speculative perfection

The owner's delivery priority is to satisfy the explicit, approved requirements of clients and users with a secure, reliable, fully functional product at the current operating scale.

- Do not delay or expand delivery for speculative future-scale architecture, theoretical optimization, cosmetic perfection, broad refactoring, or engineering work without an observed current need or an approved requirement.
- Prefer the smallest maintainable implementation that fully satisfies the requirement and its acceptance criteria.
- This is not permission to omit requested functionality, security controls, tenant isolation, privacy, data integrity, error handling, regression coverage, or required verification. A client requirement remains mandatory even when it is inconvenient.
- Revisit scale-related engineering when measured usage, an actual bottleneck, or an explicit owner-approved requirement justifies it. Do not represent deferred scale work as completed.


### Retain as Phase 1 functional acceptance

- Complete tenant/resource authorization and privacy-boundary review, including personal-vs-workspace scope, parent/child authorization, exports/downloads, API keys, reports, files, RAG and memory paths.
- Transactional audit integrity for security-sensitive mutations: a required audit event and its business mutation must succeed or roll back together. Current single-instance behavior must fail closed where the operation requires a durable audit event.
- Preserve owner immutability and prevent removal/deactivation of the last effective owner. Whether an ownership-transfer feature is required remains an explicit product-policy decision; do not infer it from this clarification.
- Invitation lifecycle correctness and authenticated two-account invitation acceptance.
- Additive migration/backfill and data-preservation checks against the currently supported application database, without destructive operations.
- Payment webhook functional verification in a sandbox/test mode when the authorized test credentials and provider environment are available. No live payment is authorized by this clarification.
- Regression tests, complete diff review, independent review, exact-head CI and accurate requirement/issue traceability.

### Defer to a later scale/readiness pass

- PostgreSQL concurrency and PostgreSQL-specific migration proof when PostgreSQL is adopted as the target production database.
- Cross-process/multi-instance audit-sequence guarantees beyond the single-instance functional requirement.
- Multi-instance, horizontal-scaling and load/throughput proof.

These deferrals must be recorded as **DEFERRED BY OWNER — SCALE READINESS**, not as implemented, tested, passed, or as silently deleted requirements. They must not be used to waive current-database data preservation, single-instance transaction rollback, append-only audit integrity, or functional authorization.

### Still blocked by explicit policy or environment evidence

- Lead-export owner-vs-workspace scope and role access remain unresolved until the owner records one policy.
- Owner-transfer/succession behavior remains unresolved; existing immutable-owner protection and blocking owner account deletion do not prove that a transfer feature is required or intentionally unsupported.
- The authenticated two-account browser acceptance and local database/app verification must still be performed in the existing local checkout. GitHub CI or mocked tests are not substitutes.
- Live invitation delivery, production payments, production database operations and deployment remain unauthorized unless separately approved.

### Phase gate

Phase 1 remains **IN PROGRESS / NOT COMPLETE** until the retained functional acceptance and exact-head verification pass. Phase 2 issue #151 remains **NOT STARTED**. This clarification alone does not close issue #150, approve PR #160, authorize a merge, or authorize a release.

**Final owner command:** Read this rule first before every AcquisitionOS task. Follow the requirements exactly. Complete Phase 1, then Phase 2, then Phase 3, and continue in order through Phase 10. Do not use assistant-generated ideas to alter the requirements. If something is unclear, stop and ask.


## 9. Owner-authorized Phase 2 early-start exception — 2026-12-28

The product owner explicitly instructed the project to proceed to the next phase after the Phase 1 blockers were reported. This is a narrow exception to §§3, 5 and 8: Phase 2 issue #151 may begin on branch test while Phase 1 remains open.

- Phase 1 / issue #150 remains **IN PROGRESS / NOT COMPLETE / NOT ACCEPTED**. No Phase 1 criterion is waived, completed by inference, or removed.
- Phase 2 / issue #151 is **IN PROGRESS — OWNER-AUTHORIZED EARLY START**. Track its implementation and evidence independently from Phase 1.
- This exception does not authorize merging PR #160, merging any Phase 2 changes, deploying, or performing production operations. Existing approvals remain required.
- Phases 3–10 remain **NOT STARTED**. No further phase may begin until Phase 2 is accepted under its own requirements and exact-head CI gate.
- Phase 1 outstanding blockers remain visible and must not be hidden by Phase 2 progress.

This dated exception changes only the permission to commence Phase 2. It does not mark Phase 1 complete or alter any security, privacy, data-integrity, testing, review or release criterion.
