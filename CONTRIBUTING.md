# Contributing to AcquisitionOS

Thank you for your interest in contributing to AcquisitionOS. This repository contains proprietary software. Please read this document and [LICENSE](LICENSE) before accessing, copying, modifying, or submitting any contribution.

## 1. Authorization comes first

- Public repository visibility is not an open-source license and does not grant permission to copy, modify, redistribute, commercially use, or create derivative works from the software.
- The repository is distributed under the proprietary terms in `LICENSE`. Contributions are accepted only from people who have received prior written authorization from the project owner/maintainers for the relevant scope.
- Before starting implementation, obtain written approval that identifies the contributor, permitted work, repository access (if any), and applicable confidentiality/IP terms. A GitHub issue, comment, fork, or pull request alone is not that authorization.
- Do not request or assume direct write access. Most approved external contributors should work in their own fork and submit a pull request. Maintainers grant the minimum access needed, for the minimum period needed.
- Submission or review of a pull request does not itself grant a license to the project or contributor, transfer ownership, or create an employment/contractor relationship. Any required IP assignment or license grant must be documented separately in writing before acceptance/merge.

If you do not have written authorization, limit activity to public, non-confidential discussion and do not clone, modify, reproduce, or redistribute proprietary materials. Ask a maintainer about the approved participation route.

## 2. What contributions are in scope

Work must be tied to an approved issue or written task. Examples include:
- Reproducible bug fixes and regression tests.
- Focused improvements to reliability, performance, accessibility, or developer experience.
- Documentation corrections and narrowly scoped developer tooling.
- Security fixes coordinated under [SECURITY.md](SECURITY.md).

Before implementing a feature, discuss its user problem, acceptance criteria, API/data impact, rollout, and test plan. Do not start broad refactors or product redesigns without explicit approval.

## 3. Repository and branch model

- `develop` is the integration branch for approved day-to-day development.
- `main` is the stable/release branch. Do not target it for ordinary feature work; only maintainers may authorize release or documentation synchronization PRs to `main`.
- Never push directly to `main` or `develop`. All changes go through pull requests.
- Use a short-lived branch from the latest `develop`, unless a maintainer explicitly specifies another base:
  - `feat/<issue>-short-description`
  - `fix/<issue>-short-description`
  - `docs/<short-description>`
  - `test/<short-description>`
  - `chore/<short-description>`
- Keep each PR focused. Do not combine unrelated fixes, formatting sweeps, dependency upgrades, or refactors.
- Do not force-push shared branches or rewrite branch history after review has started without maintainer approval.

Suggested workflow (after authorization):
1. Read this guide, the issue, relevant architecture/docs, and existing tests.
2. Ask a maintainer to assign/approve the task and clarify acceptance criteria.
3. Fork the repository (or use the specifically authorized branch/access arrangement).
4. Branch from the current `develop`; keep your branch up to date without overwriting other work.
5. Implement the smallest complete change and add/update tests and docs.
6. Run the applicable checks locally and record exact results.
7. Open a PR targeting `develop`, complete the template, and link the issue.
8. Respond to review feedback; maintainers decide approval and merge.

## 4. Pull request requirements

Every PR must:
- Target `develop` unless a maintainer explicitly directs otherwise.
- Reference the approved issue/task and explain the problem, root cause, solution, scope, and observable behavior change.
- State what was deliberately not changed.
- Include test commands and truthful pass/fail results; never claim checks ran if they did not.
- Include screenshots or a short recording for user-visible changes, where useful.
- Describe database/schema migrations, backfills, feature flags, config changes, new environment variables, dependencies, and operational risks.
- Include rollback or mitigation notes for risky changes.
- Update relevant documentation and tests.
- Contain no secrets, credentials, personal data, customer data, production exports, or unrelated generated files.
- Pass required CI checks and receive maintainer review before merge.

Do not self-approve or merge your own PR. Do not bypass failing checks, dismiss reviews, or use admin overrides. Maintainers may request changes, close out-of-scope PRs, or require a smaller PR.

## 5. Quality and engineering rules

- Follow the patterns and conventions already present in the affected module. Avoid unrelated architectural changes.
- Preserve existing public behavior and API compatibility unless the approved issue explicitly changes them.
- Add regression coverage for bug fixes. Test success, failure, validation, authorization, and relevant edge cases.
- Do not weaken tests, delete meaningful assertions, add blanket lint suppressions, disable CI jobs, or skip tests merely to make CI green.
- Do not introduce `any`, unsafe casts, swallowed exceptions, silent fallbacks, or TODO-only implementations without a clear technical reason and reviewer approval.
- Validate inputs at trust boundaries; enforce authorization on the server, not only in the UI.
- Avoid logging tokens, credentials, personal data, message bodies, or sensitive customer information.
- Keep dependencies minimal. Explain why a dependency is needed, its maintenance/security posture, bundle/runtime impact, and license. No dependency upgrades or lockfile regeneration unrelated to the task.
- Do not change the established UI baseline, visual system, navigation, or interaction patterns unless the approved task explicitly requires it. Include responsive and accessibility checks for approved UI changes.
- Do not claim a provider integration works without testing it against an approved test/sandbox environment.

## 6. Restricted changes — maintainer approval required before implementation

The following are not ordinary contributor tasks. Obtain explicit written approval and a scoped issue first:
- Authentication, authorization, RBAC, session handling, account recovery, billing, payments, credits, subscription entitlements, tenant isolation, or organization membership.
- Database schema, migrations, data retention/deletion, seed scripts, production data, or database/backup operations.
- AI prompts, model routing, agent autonomy, RAG ingestion/retrieval, provider credentials, outbound messaging, email/WhatsApp/Telegram/LinkedIn integrations, or rate-limit behavior.
- Secrets/configuration, CI/CD, deployment, infrastructure, cloud permissions, storage, logging/monitoring, or security controls.
- Changes to licensing, legal notices, privacy/data handling, telemetry, analytics, or user consent.
- Large dependency changes, framework upgrades, repository-wide refactors, generated code, or changes affecting release processes.

Never run destructive database commands or production operations as part of a contribution. Use isolated local/test resources and documented fixtures. Never use real customer data or production credentials.

## 7. Security and confidential information

- Never commit `.env` files, tokens, private keys, certificates, passwords, database dumps, customer records, production logs, or private communications.
- Do not publish vulnerability details, exploit code, credentials, or sensitive architecture in public issues or PRs. Follow [SECURITY.md](SECURITY.md).
- Do not test against production systems, third-party accounts, or external services without explicit written authorization.
- Do not add tracking, telemetry, data collection, or outbound network behavior without explicit approval and documentation.
- Immediately notify a maintainer privately if you accidentally expose a secret or sensitive data; do not attempt to conceal it by rewriting history without coordination.

## 8. Commit messages

Use clear, imperative, scoped messages. Conventional Commit prefixes are preferred:
- `feat: ...`
- `fix: ...`
- `docs: ...`
- `test: ...`
- `refactor: ...`
- `chore: ...`
- `security: ...`

Keep commits focused and avoid including unrelated files.

## 9. Review, attribution, and acceptance

Maintainers are responsible for final scope, security, architecture, and merge decisions. Review may include code quality, tests, security, licensing/IP authorization, compatibility, and product fit. A passing CI run is necessary but not sufficient for acceptance.

Do not add another person's name, email, employer, or attribution without permission. Do not submit code or content you do not have the right to contribute. Any separate contributor agreement or written authorization takes precedence where applicable.

## 10. Questions

Open a non-sensitive discussion or issue for process questions. For private authorization, access, or security matters, contact a repository maintainer through a private channel. Do not post confidential information publicly.
