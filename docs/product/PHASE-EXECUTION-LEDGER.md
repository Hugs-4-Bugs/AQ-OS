# AcquisitionOS — Phase Execution Ledger

**Implementation branch:** `test`  
**Base branch:** `develop`  
**Policy:** Strict sequential execution. No phase N+1 work begins until phase N meets all acceptance criteria and exact-head required CI is green.  
**Phase 0:** Baseline/evidence inventory recorded as complete for planning purposes; implementation verification continues per phase-specific evidence.  
**Last updated:** 2026-12-10

## Global gate

For every phase, record requirement-to-code-to-test mapping, additive/reversible migrations, security/privacy review, complete diff review, local/static test evidence, focused PR, exact tested commit SHA, all required GitHub Actions results, issue updates, docs/manifest updates, blockers and explicit exit decision. A missing or unavailable check is BLOCKED, never passed. Failed CI must be fixed on `test` and rerun on the new exact head. Do not proceed to the next phase on a red, stale, pending, skipped-required, cancelled, or partial CI run.

## Phase status

| Phase | Scope | Issue | Status | Exit gate |
|---|---|---:|---|---|
| 1 | Multi-tenant foundations, RBAC, seats | #150 | IN PROGRESS | Not met — implementation review, migrations, tests, local verification and exact-head CI pending |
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
- Tests run/results: NOT YET VERIFIED for the latest exact head.
- PR: not yet confirmed in this ledger.
- Required migration/concurrency/two-workspace/seat downgrade integration evidence: pending.
- Local Mac verification: pending owner-controlled branch switch and pull.
- Exact-head CI: pending; no green run is recorded here.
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
