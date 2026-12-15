# Phase 1 — tenant-isolation resource inventory (2026-12-15)

This inventory is an explicit audit worksheet for issue #150. A route appearing in a list is not proof that its data is shared or workspace-owned. Each route must be classified by its authoritative owner field and access rule before a fix is applied.

## Verified baseline

- Current Phase 1 source baseline: `test` / `36c2df30357694388996cebaeeef78fd024821e1`.
- Exact-head CI: [#49294198020](https://github.com/Hugs-4-Bugs/AQ-OS/actions/runs/49294198020) — TypeScript/ESLint, complete Vitest, and production build passed.
- This is a GitHub source and CI review. No local checkout, local database, secrets, production DB, paid provider, live email, payment or browser session was accessed.

## Resource ownership policy

| Resource class | Intended owner scope | Security rule |
|---|---|---|
| Personal leads | User | Owner only; null organization IDs must never imply same tenant |
| Workspace leads | Active workspace | Same non-null org plus active membership; no body/JWT-only workspace trust |
| Lead children (notes, activities, communications, reminders, deals) | Parent lead | Resolve and authorize parent first; every child read/write must stay bound to that parent |
| Deals list / personal deals | User unless explicit workspace model is approved | Preserve current owner-only list behavior until product contract explicitly changes |
| API keys | User and optional org scope | Key owner and key org must be validated; personal keys do not become workspace-wide |
| Workflow/agent runs, memory, approvals | User and/or explicit org scope per schema | Scope at list, detail, execute, replay, resume, approval and memory retrieval paths |
| Exports, reports, files, RAG | Requester/owner and optional workspace | Authorization before file/data generation and at download; signed links must be scoped/expiring |
| Billing, invoices, subscriptions | Billing owner/customer account | Never infer workspace access from membership alone; enforce customer ownership and admin policy |

## Current findings from source

### Confirmed source controls

- `src/lib/lead-resolution.ts::canUserAccessLead` denies null-to-null org matching and allows owner or matching workspace.
- `/api/leads/[id]` validates persisted active membership before workspace sharing.
- Lead notes, activities, communications, deals-for-lead, reminders and outreach routes inspected use the shared lead helper in their primary authorization path.
- The historical pentest report's solo-user `null === null` leak was directly addressed in the current lead resolver and primary lead detail route. Do not treat historical exploit details as a current live exploit without a live reproduction.
- Lead execution paths deliberately remain owner-scoped; this is an explicit documented rule in `src/lib/lead-resolution.ts`, not an accidental omission.

### Findings requiring correction/decision

1. `/api/leads/[id]/research` uses `where: { id: leadId, userId: user.id }`. It blocks cross-user access, but does not use shared-workspace authorization. Decide from the product contract whether research is personal-only or a workspace-shared lead capability; do not silently broaden it.
2. `/api/deals/[id]` loads by `{ id, lead: { userId: user.id } }`, then updates by raw deal ID. Its current authorization excludes legitimate same-workspace members, and the write predicate is not tied to the loaded lead owner/org. Its follow-up lead-stage writes are separate and non-transactional. Fix only after a regression test defines intended personal vs workspace behavior.
3. `/api/deals` is deliberately owner-only (the source comment says this was done to close a prior cross-tenant leak). Keep owner-only unless a separate approved workspace-deal contract is introduced.
4. `/api/leads/export` delegates to `exportCSV/exportJSON/exportXLSX(user.id, filters)`. Confirm each service's query predicates remain strictly owner-scoped; workspace-sharing must not accidentally expand personal exports.
5. Some parent-child routes authorize a lead, then access the child table only by `leadId`. This is safe only if child queries/writes occur against that same authorized parent and mutation paths prevent a concurrent ownership transition; transaction-bound checks remain to be evaluated.

## Required next tests

- Two solo users (both orgId null): cannot list, read, mutate, export or generate research from the other's lead.
- Two different workspaces: every parent and child API denies cross-workspace access.
- Same active workspace: verify intended shared-lead operations according to the approved resource policy.
- Suspended/deactivated member: denied shared workspace access even with a still-valid JWT.
- Parent/child ID mismatch: never read or mutate child data through a different URL parent.
- Concurrent membership suspension or ownership change: no request commits a write after authorization becomes invalid.
- API key: personal and org-scoped keys must have distinct documented resource scopes.
- Exports/download links/RAG and agent memory: owner/tenant authorization applied before materialization/retrieval.

## Release status

This inventory is partial and does not close the 594-route application API tree. The 228 candidate routes identified by name must be classified by resource and ownership before Phase 1 can exit. Missing route-level evidence is a blocker, not a pass.
