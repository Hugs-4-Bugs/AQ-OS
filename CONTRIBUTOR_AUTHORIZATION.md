# Contributor Authorization and Access

This document describes the operational approval process. It does not itself grant a license, repository access, employment, or permission to use proprietary materials.

## Before work begins

A maintainer must record written approval covering:
1. Contributor identity (GitHub account and verified contact route).
2. Exact issue/task and permitted files or subsystem.
3. Whether the contributor may view, clone, modify, test, or submit changes.
4. Approved access route: fork-based PR, temporary collaborator role, or another defined arrangement.
5. Confidentiality, data-handling, and security expectations.
6. Required IP assignment or license grant, in a separate written agreement approved by the project owner.
7. Expected completion/review date and access expiry/revocation conditions.

Do not copy or modify proprietary code until authorization is explicit. Silence, repository visibility, issue assignment, or PR submission is not authorization.

## Least-privilege access model

| Participant | Default access | Permitted activity |
| --- | --- | --- |
| Interested public contributor | No write access | Public, non-sensitive process questions; request authorization |
| Approved external contributor | Fork-based PR unless otherwise authorized | Work only within approved scope; no direct upstream push |
| Trusted maintainer | Minimum repository role required | Review, triage, branch administration, and merges as assigned |
| Repository owner/admin | Administrative access | Settings, access, protections, releases, and governance |

Do not grant Admin, Maintain, or unrestricted Write access merely to enable a contribution. Prefer a fork and PR. If direct collaboration is necessary, grant the narrowest available role and revoke it when the task ends.

## Required controls

- Require PRs for all changes; no direct pushes to protected branches.
- Use `develop` for integration and reserve `main` for stable releases or maintainer-approved synchronization.
- Require CI and maintainer review before merge.
- Keep credentials and production data out of contributor environments.
- Use isolated test databases and sandbox integrations.
- Revoke access when authorization expires, the task is complete, or a security concern arises.

## Review and acceptance

A PR is a proposed change. Maintainers may request revisions or reject it. Before merge, verify scope authorization, CI/tests, absence of secrets/confidential data/unauthorized third-party material, relevant regression tests/docs, and separately documented IP rights.

Never infer IP ownership or license rights from a GitHub contribution graph, commit, PR, or merge.
