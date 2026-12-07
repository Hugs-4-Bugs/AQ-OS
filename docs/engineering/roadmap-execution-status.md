# AQ-OS Engineering Roadmap Execution Status

**Last audited:** 2026-12-07 (10:26 IST)  
**Repository:** `Hugs-4-Bugs/AQ-OS`  
**Working branch policy:** feature branches based on `develop`; pull requests target `develop`. Never modify `main` or `master` as part of this work.

This document is the durable execution log for the engineering roadmap. It records verified repository and CI evidence; it is not a declaration of production readiness.

## Executive status

**Roadmap: INCOMPLETE. Release readiness: BLOCKED.**

The initial CI workflow is implemented in PR #130 and its first full run exposed real repository failures. PR #131 improves the workflow and test bootstrap. Its latest run is still in progress as of this audit.

| Gate | Latest verified result | Status |
|---|---|---|
| Production Next.js build | Passed in PR #131 run #2 | Passing for that commit only |
| TypeScript | 560 diagnostics across 182 files in PR #131 run #2 | Blocked |
| Vitest | 115 failed tests, 165 passed, 1 skipped; 16 failed files in PR #131 run #2 | Blocked |
| ESLint | Not reached because TypeScript step failed first | Not verified |
| Encryption hardening | PR #129 open; no merge | Pending |
| PostgreSQL compatibility | Active schema is SQLite; alternate production schema is incomplete | Blocked |
| Hosting/deployment | Render blueprint exists, but no live deployment was verified | Unverified |
| Branch protection | Not enabled; wait for stable required checks | Pending |
| Production backup/restore | Scripts exist; isolated restore evidence not yet verified | Pending |
| Consent/rate-limit enforcement | Known gaps remain | Pending |
| Meeting adapters / nonce cleanup | Provider adapters are incomplete; nonce cleanup job is absent | Pending |
| Legal/policy review | Requires authorized company/legal facts | Blocked |

## Roadmap issue register

### P0 — Security and release blockers

- [#75 Encryption key remediation](https://github.com/Hugs-4-Bugs/AQ-OS/issues/75) — implementation is in [PR #129](https://github.com/Hugs-4-Bugs/AQ-OS/pull/129); awaiting CI and review.
- [#73 Production database provider and migration compatibility](https://github.com/Hugs-4-Bugs/AQ-OS/issues/73) — active Prisma schema uses SQLite (137 models); `schema.production.prisma` is PostgreSQL but only contains 6 models and is not a safe replacement. No migration or production DB operation has been run.
- [#82 Full regression, TypeScript and production build](https://github.com/Hugs-4-Bugs/AQ-OS/issues/82) — current CI evidence below; remains open.
- [#72 Backend hosting/runtime configuration](https://github.com/Hugs-4-Bugs/AQ-OS/issues/72) — Render topology manifest found, but live service/deployment not verified.
- [#78 Legal entity and policy review](https://github.com/Hugs-4-Bugs/AQ-OS/issues/78) — requires verified company/operator/contact and legal-policy approval.

### P1 — CI/CD and operational readiness

- [#77 CI/CD and branch protection](https://github.com/Hugs-4-Bugs/AQ-OS/issues/77) — CI workflow in PR #130, refinements in PR #131; branch protection deliberately not enabled until required checks pass consistently.
- [#76 Backup and restore verification](https://github.com/Hugs-4-Bugs/AQ-OS/issues/76) — backup/restore scripts exist; restore validation must run only against a disposable isolated database.
- [#81 Consent and rate-limiting gaps](https://github.com/Hugs-4-Bugs/AQ-OS/issues/81) — enforcement paths still require implementation and regression coverage.

### P2 — Product completion and integrations

- [#80 Meeting adapters and nonce retention](https://github.com/Hugs-4-Bugs/AQ-OS/issues/80) — Zoom/Teams/Calendly adapter stubs and OAuth nonce retention cleanup remain incomplete.

## CI implementation history

### PR #130 — Initial quality gates

[PR #130](https://github.com/Hugs-4-Bugs/AQ-OS/pull/130) introduced three separate GitHub Actions jobs:
1. Complete Vitest suite.
2. TypeScript and ESLint.
3. Production Next.js build.

The workflow is scoped to pull requests and pushes targeting `develop`, plus manual dispatch. It uses local SQLite and CI-only dummy credentials. It contains no deployment step and does not target `main` or `master`.

### PR #131 — CI/test bootstrap fixes

[PR #131](https://github.com/Hugs-4-Bugs/AQ-OS/pull/131) corrects:
- Explicit installation of dev dependencies in all jobs, including the production build job.
- Unsupported Vitest `deps.cacheDir` configuration.
- Missing explicit `vi` import in the shared setup.
- Missing deterministic SQLite schema fixture creation before isolated workers start.
- Host-specific test fixture paths and an unsafe persistence test.

The persistence regression test previously depended on `/home/z/my-project/db/custom.db` and queried records using real-looking account email addresses. It has been replaced with a disposable temporary project, synthetic database bytes, and assertions against the real cleanup script. The test no longer reads or copies a developer/production database.

### Latest completed CI evidence before the current rerun

PR #131 run #2 (commit `58ad258f9752dc3ea2ca0ed9d8a60d60adbc87a7`):
- Production build: **passed**.
- TypeScript: **failed with 560 diagnostics across 182 files**.
- Vitest: **115 failed, 165 passed, 1 skipped; 16 test files failed**.
- ESLint: skipped because TypeScript failed before the lint step.

The failing tests include host-specific filesystem assumptions, database-path initialization errors, consent-state setup mismatches, and a mail test attempting to contact `smtp.test.com`. That outbound-network behavior must be removed or fully mocked before CI is considered safe and deterministic.

The current PR #131 head has additional test-isolation changes and a new CI run. Its result must be inspected before merging.

## Safety constraints

- Do not switch the active SQLite datasource to PostgreSQL until full schema parity, migration SQL, runtime compatibility, backups, and provider ownership are verified.
- Do not run `prisma db push`, migrations, resets, or production writes against any live database during CI work.
- Do not bundle or copy a real customer database into CI fixtures or build artifacts.
- Do not allow tests to send real email, WhatsApp, LinkedIn, calendar, or provider API traffic. Tests must use controlled mocks or isolated test services.
- Do not deploy or change production environment variables without explicit authorization and confirmed target service.
- Do not weaken TypeScript/test/build checks to obtain a green status.
- Do not merge PRs until required checks pass and the change has been reviewed.
- Keep native GitHub Discussions disabled; record engineering discussion in issue/PR comments unless the repository owner explicitly approves enabling Discussions.

## Next execution order

1. Finish the latest PR #131 CI run; fix the newly surfaced test isolation and external-network failures.
2. Eliminate the 560 TypeScript diagnostics by subsystem, preserving strict type checking. Track the before/after diagnostic count per batch.
3. Repair the remaining failing test files, prioritizing DB path isolation and eliminating all outbound network side effects.
4. Re-run full Vitest, TypeScript, ESLint, and production build from the same PR head.
5. Validate PR #129 encryption behavior and review; merge only after all required evidence is green.
6. Complete PostgreSQL schema parity and a reviewed migration plan without touching production data.
7. Verify the actual hosting provider/service and runtime configuration before implementing CD.
8. Validate backup/restore on a disposable DB; implement consent/rate-limit enforcement; then meeting adapters and nonce cleanup.
9. Complete policy/legal documentation only after company facts are confirmed by an authorized owner.
10. Enable branch protection only after stable required checks exist and pass.

## Work history

| Date | Change | Evidence |
|---|---|---|
| 2026-12-07 | CI workflow introduced | PR #130 |
| 2026-12-07 | CI bootstrap and test fixture corrections | PR #131, commit `58ad258f9752dc3ea2ca0ed9d8a60d60adbc87a7` |
| 2026-12-07 | Persistence test isolated from real database paths and user records | PR #131, commit `1f27df7a86ba1ff64fcc6a332f9a7b086464ed84` |
| 2026-12-07 | Z-AI gateway test fixture changed to OS temp directory | PR #131, commit `e8911b0508749f030373654f635aa9f92803e42d` |
| 2026-12-07 | CI failure evidence added to issues #77 and #82 | GitHub issue comments |

**Do not mark any roadmap item complete based solely on code presence. Completion requires implementation, tests, CI evidence, documentation, and any required operational verification.**


## Follow-up audit — 2026-12-07 10:26 IST

The PR #132 head was rechecked after the previous audit. GitHub reports branch `develop` at `ff35900ac80906c884c4653c9d2771c56da632c0` (tree `00adfac1dcbfb0f248c5283c57cbb19344e1e70c`); the feature branch is `fix/aqos-stabilize-ci-and-complete-blockers`. No changes were made to `develop`, `main`, or `master`.

### Latest independently inspected CI evidence

PR #132 run #61, associated with feature commit `4e296bc482173149afcfb99d3074a595f2de9405` (merge ref `704341a33b1c3aff237954f1cc2d719ca1aabb0d`):
- Production build: **passed**.
- Vitest: **4 test files failed, 178 passed, 1 skipped; 18 failed tests**.
- TypeScript: **237 diagnostics**; ESLint was skipped because TypeScript failed.
- Main failing groups: acquisition lifecycle (5 stages), agent tool dispatcher authorization fixture (11 tests), admin audit permission expectation (1), and model routing (1).
- The agent-tool test mock omitted the canonical `getEntitlements(plan)` lookup; the fixture has since been updated to mock both user-plan and canonical feature-map lookups without weakening production authorization.

### Additional source corrections committed after run #61

The following changes are on the feature branch and **have not yet been validated by a subsequent CI run**:
- `0c4a7f4`: fix meeting reminder offset variable shadowing.
- `76f05b0`: filter nullable lead IDs and remove an undefined `userId` reference when emitting workflow completion.
- `7381ed2`: resolve email-service configuration from the email module and provide the required plain-text email body in payment recovery.
- `fe92c9e`: handle missing Telegram reconnect-attempt counts.
- `e3902fe`: make the already-refunded payment guard reachable before the completed-payment guard.
- `8f5a474`: ignore null intent values when updating reply-intelligence analytics buckets.
- `2fadab7`: mock the canonical plan entitlement lookup in agent-tool tests.
- `a015e84`: do not emit tenant continuation events for system-owned executions without a real tenant owner.

### Remaining blockers

The roadmap remains **INCOMPLETE / RELEASE BLOCKED**. The latest inspected run has 237 TypeScript diagnostics, 18 failing tests across 4 test files, and no ESLint result. The lifecycle HTTP test still needs database/route fixture reconciliation. The admin permission expectation and model-routing test need investigation against intended policy and behavior, not relaxed assertions. Issues #72, #73, #76, #77, #78, #80, #81, and #82 remain open. PR #129 remains open pending encryption verification. No merge, deployment, production DB change, secrets change, or branch-protection change was performed.

### Next steps

1. Obtain a new CI run on the updated PR #132 head and capture exact run/commit evidence.
2. Fix the lifecycle route/database mismatch and remaining isolated test failures; preserve authorization policy.
3. Reduce all TypeScript diagnostics in subsystem batches; run ESLint independently after TypeScript is clean.
4. Remove `typescript.ignoreBuildErrors` only after a clean typecheck, then rerun the production build.
5. Continue P0/P1/P2 implementation and operational verification in the safety order above.
