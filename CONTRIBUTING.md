# Contributing to AcquisitionOS

Thank you for your interest in AcquisitionOS. This repository contains proprietary software. Read this guide and [LICENSE](LICENSE) before accessing, copying, modifying, or submitting a contribution.

## 1. Authorization comes first

- Public repository visibility is not an open-source license and does not grant permission to copy, modify, redistribute, commercially use, or create derivative works.
- Contributions are accepted only from people who have received prior written authorization from the project owner/maintainers for the relevant scope.
- Written approval must identify the contributor, permitted task/files/subsystem, access route, confidentiality and data-handling obligations, and applicable IP terms.
- A GitHub issue, assignment, comment, fork, or pull request alone is not authorization. Do not start copying or modifying proprietary code until written authorization is explicit.
- Do not assume direct write access. Approved external contributors should normally work in a fork and submit a PR. Maintainers grant only the minimum access required and revoke it when no longer needed.
- PR submission, review, or merge does not by itself grant a license, transfer ownership, or create an employment/contractor relationship. Any required IP assignment or license grant must be documented separately in writing before acceptance/merge.

Without written authorization, limit participation to public, non-sensitive discussion. Do not clone, modify, reproduce, or redistribute proprietary materials.

## 2. Scope

Work must be tied to an approved issue or written task. Examples: reproducible bug fixes with regression tests, focused reliability/performance/accessibility improvements, documentation corrections, and narrowly scoped developer tooling.

Discuss the user problem, acceptance criteria, API/data impact, rollout, and test plan before implementing features. No broad refactors, redesigns, or speculative features without explicit approval.

## 3. Branch and repository model

- `develop` is the integration branch for approved day-to-day development.
- `main` is the stable/release branch. Ordinary feature work must not target `main`; only maintainers may authorize release or documentation synchronization PRs.
- Never push directly to `main` or `develop`. All changes go through PRs.
- Create short-lived branches from latest `develop`: `feat/<issue>-description`, `fix/<issue>-description`, `docs/<description>`, `test/<description>`, or `chore/<description>`.
- Keep PRs focused. No unrelated fixes, formatting sweeps, dependency upgrades, or refactors.
- Do not force-push shared branches or rewrite reviewed history without maintainer approval.

Approved workflow:
1. Read this guide, the issue, relevant architecture/docs, and existing tests.
2. Obtain maintainer assignment/approval and written contributor authorization.
3. Fork or use the explicitly authorized access arrangement.
4. Branch from current `develop`; do not overwrite others' work.
5. Implement the smallest complete change with tests and docs.
6. Run applicable checks locally and report exact results.
7. Open a PR targeting `develop`, complete the template, and link the issue.
8. Address review feedback. Maintainers decide approval and merge.

## 4. Pull request requirements

Every PR must target `develop` unless explicitly directed otherwise; reference the approved issue; explain problem, root cause, solution, scope, and behavior change; state what was not changed; report actual test commands/results; include screenshots for UI changes; describe migrations, backfills, flags, config, env vars, dependencies, and operational risks; include rollback/mitigation for risky changes; and update relevant tests/docs.

Never include secrets, credentials, personal/customer data, production exports, or unrelated generated files. Required CI must pass and a maintainer must review before merge. Do not self-approve, merge your own PR, bypass failing checks, dismiss required reviews, or use admin overrides. Maintainers may request changes or close out-of-scope PRs.

## 5. Engineering quality

- Follow existing module patterns; avoid unrelated architecture changes.
- Preserve existing API and user-visible behavior unless the approved issue explicitly changes them.
- Add regression tests for bug fixes; cover success, failure, validation, authorization, and edge cases as relevant.
- Do not weaken tests, remove meaningful assertions, add blanket lint suppressions, disable CI, or skip tests to obtain a green build.
- Avoid unsafe casts, swallowed exceptions, silent fallbacks, and TODO-only implementations without justification and review.
- Validate trust-boundary inputs and enforce authorization server-side.
- Never log tokens, credentials, personal data, message bodies, or sensitive customer information.
- Keep dependencies minimal; justify need, maintenance/security posture, license, and runtime/bundle impact. No unrelated lockfile regeneration.
- Preserve the established UI baseline, design system, navigation, and interaction patterns unless the approved task explicitly requires change. Test responsive behavior and accessibility for approved UI changes.
- Do not claim provider integrations work without testing in an approved sandbox.

## 6. Restricted work — written maintainer approval required first

This includes authentication, authorization, RBAC, sessions, account recovery, billing/payments/credits/entitlements, tenant isolation, database schema/migrations/backfills/seeds/retention/deletion, AI prompts/model routing/agents/RAG, provider credentials and outbound messaging integrations, CI/CD/deployments/infrastructure/cloud permissions, secrets/configuration, logging/monitoring, licensing/legal/privacy/telemetry/consent, framework upgrades, large dependency changes, repository-wide refactors, and release processes.

Never run destructive database commands or production operations for a contribution. Use isolated test resources and fixtures. Never use production credentials or real customer data.

## 7. Security and confidentiality

Never commit `.env` files, tokens, private keys, certificates, passwords, database dumps, customer records, production logs, or private communications. Do not test production or third-party systems without explicit written authorization. Do not add tracking, telemetry, data collection, or outbound network behavior without approval. Report exposed secrets privately and coordinate remediation; do not conceal an incident by rewriting history.

For vulnerabilities, follow [SECURITY.md](SECURITY.md), not public issue reporting.

## 8. Commit messages

Use clear imperative messages; Conventional Commit prefixes are preferred: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`, `security:`. Keep commits focused.

## 9. Review and acceptance

Maintainers decide scope, security, architecture, and merge. Review includes authorization/IP terms, tests, security, compatibility, and product fit. Green CI is necessary but not sufficient. Do not use third-party code/content unless its license permits the intended use. Do not add another person's attribution without permission.

## 10. Questions

Use public discussions/issues only for non-sensitive questions. Contact a maintainer privately for authorization, access, or security matters. Never post confidential information publicly.
