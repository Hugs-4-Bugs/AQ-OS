# AcquisitionOS — Resource Authorization Inventory (Exhaustive)

**Task:** W1-A / Mandate §4.1 — resource/API classification + missing-authorization audit.
**Base:** branch `mega-swarm` (origin/test) @ `b2dbb1547f73fd1845af7e5c56a8351c709f367d`.
**Method:** every exported HTTP handler of all **712** `src/app/api/**/route.ts` files was
statically classified (wrapper usage, delegation targets, secret verification, ownership
predicates), with dynamic spot-verification of delegation chains (e.g. `PATCH` → wrapped
`PUT`) and of service-layer ownership enforcement for the fix-scope domains
(`admin/**`, `files/**` *(does not exist)*, `reports/**`, `integrations/**`, `exports/**` —
only `/api/export` exists). **Server actions: 0 files** — this codebase uses API routes
exclusively by ADR (`docs/developer/CONTRIBUTING.md`).

**Companion machine-readable artifact:** `src/lib/security/route-inventory.ts`
(typed `ROUTE_INVENTORY` const with per-route wrappers/scope/status/notes).

## Status vocabulary

| Status | Meaning |
|---|---|
| `OK` | Handler authenticates (wrapper or inline) and serves the correct ownership scope |
| `PUBLIC_BY_DESIGN` | Intentionally unauthenticated (auth flows, health, tracking, OAuth callbacks, token-verified webhooks, dev-gated diagnostics, token-protected ops endpoints) |
| `MISSING_AUTHZ` | Authenticated access to a foreign/ownerless resource — **0 findings** |
| `MISSING_WORKSPACE_SCOPE` | Authenticated but no tenant predicate — **0 confirmed findings** (see §Review candidates) |

## Summary

- **Total API routes:** 712 (route files; some export multiple methods)
- **Server actions:** 0
- **By status:** `OK` 666 · `PUBLIC_BY_DESIGN` 46 · `MISSING_AUTHZ` 0 · `MISSING_WORKSPACE_SCOPE` 0
- **By ownership scope:** user-scoped 460 · workspace-scoped 112 · admin-platform 64 · public 42 · cron-secret 16 · api-key-tenant 9 · webhook-secret 5 · dev-gated 3 · ops-token 1
- **By auth wrapper family:** `withAuth` 472 · `withSuperAdmin` 46 · `withPermissionAndMfa` 16 · `withDualAuthPermission` 16 · `withPermission` 15 · `withApiKey` 9 · `withAdmin` 2 · inline `getAuthUser`/`requireAuth` 64 · `verifyToken` inline 4 · plan-gates (`withFeature`/`withCredits`) 1 · CRON_SECRET 16 · webhook-secret 5 · dev-only 3 · none (public) 43
- **Domains:** 81 (largest: admin 51, settings 50, dashboard 50, auth 33, leads 32, payments 31, meetings 27, workflows 26, integrations 25, gmail 22 …)

### Prior work respected (no duplication)

Phase 1 P0-1 (see `docs/product/PHASE-EXECUTION-LEDGER.md`) had already landed
tenant-authorization fixes for deals, lead reminders, meeting orchestration/CRM-sync,
notifications, invitations, workspace reads and `getAuthUser()` membership validation —
all re-verified here and counted as `OK`. Phase 2 BYOK control-plane hardening of
`/api/integrations/ai-providers*` (user-scoped AES-GCM storage, no silent platform
fallback, validation-before-activation) is likewise present and counted `OK`.

## Findings (W1-A scope: admin / files / reports / integrations / exports)

**No `MISSING_AUTHZ` and no `MISSING_WORKSPACE_SCOPE` defects exist in the W1-A fix
domains on this base.** Every handler is wrapped (`withSuperAdmin`, `withPermissionAndMfa`,
`withAuth`, `withFeature`/`withCredits`, `requireAuth`) or public-by-design, with ownership
enforced either in the route predicate (`{ id, userId }`) or in the backing service
(`connection-service`, `advanced-reports-service` — both re-verified fail-closed).
Consequently **no route code changes were required by (b)**; protective characterization
tests were added instead (see §Tests). `src/app/api/files/**` and `src/app/api/exports/**`
do not exist as directories; the general export surface is the single guarded
`/api/export` + `/api/export/preview` pair (plus the user-facing
`/api/settings/account/export-*` pair, which is token-hash hardened).

### F1 (informational, outside W1-A fix domains — open redirect)
`GET /api/gmail/tracking/click` (`src/app/api/gmail/tracking/click/route.ts`) redirects to a
**fully attacker-controlled** base64url `?url=` parameter — including when the tracking id
is invalid ("try to redirect to the URL anyway") and in the catch-all error path. No
protocol/origin allowlist exists. Contrast `/api/email/tracking/click/[id]`, whose redirect
URL is server-stored per tracking id. **Recommended fix:** validate decoded URL against an
http(s)+origin policy, or store the URL server-side like the email-tracking variant. Not
fixed here: `gmail/**` is not a W1-A scope domain.

### F2 (known, documented, accepted-for-now — MFA asymmetry)
`withPermission`/`withPermissionAndMfa` **do not enforce MFA for `super_admin`** the way
`withSuperAdmin` does; `tests/api/admin-security-routes.test.ts` explicitly asserts this
gap ("super_admin without MFA → 200 (the gap)") for the 16 `withPermissionAndMfa` admin
routes. Any change belongs in `src/lib/auth-middleware.ts` (shared infra — coordinator
decision), not in per-route files.

### F3 (design note — tenant-admin reachability)
Two non-`/api/admin` routes use `withAdmin` (tenant `owner`/`admin` roles accepted):
`/api/payments/config-status` (config availability only) and `/api/metrics/dashboard`
(payload is role-scoped: tenant admins receive only their own account's rows; raw SQL and
cross-user traces are stripped). Deliberate design (fix 2026-09-29); recorded here for
completeness.

## Review candidates (static-analysis flags — NOT confirmed defects)

The following authenticated `[id]`-style routes contain no textual user/org predicate in the
route handler itself. Each was **manually inspected**: ownership is enforced via
`resolveWorkspaceActor(user)` + service-layer predicates (workspace actor object), so they
are classified `OK` here. Listed for the owning agents' verification backlog:
`/api/business-units/[id]/rollup`, `/api/business-units/reports/[reportId]{,/compute}`,
`/api/custom-objects/[id]/links{,/[linkId]{,/values}}`,
`/api/custom-objects/[id]/segments{,/[segmentId]{,/preview}}`.

Domains where service-level tenant scoping was **not** re-verified end-to-end in this
session (route wrappers verified only; owners may extend the audit):
`analytics/**` (formulas/insights/anomalies/share), `agents/**`, `ai/**` (RAG ingest),
`autonomous/**`, `messaging/**`, `sequences/**`, `business-units/**`, `custom-objects/**`,
`crm/**`, `dashboard/**`, `competitors/**`, `social/**`, `email/**`, `gap-analysis/**`,
`prospecting/**`, `sdr/**`, `team/**`, `webhooks/**`, `onboarding/**`, `billing/**`,
`subscriptions/**`, `credits/**`, `support/**`, `gdpr/**` (non-retention), `events/**`,
`realtime/**`, `templates/**`, `email-verification/**`, `competitor/**`,
`autonomous-outreach/**`, `reply-intelligence/**`, `reply-intel/**`, `hot-leads/**`,
`insights/**`, `messages/**`, `calendar/**` (non-callback), `telegram/**`, `whatsapp/**`
(non-webhook), `gmail/**` (non-callback/tracking), `outreach/**`, `campaigns/**`,
`discovery/**`, `lead-discovery/**`, `connected-accounts/**` (non-catalog), `metrics/**`
(non-scrape), `payments/**` (non-listed), `leads/**` (W1-D), `deals/**` `reminders/**`
`meetings/**` `notifications/**` `contacts/**` `business-profiles/**` `workflows/**`
`autopilot/**` `proposals/**` `api-keys` `webhooks` (W1-B/D — prior-session fixes present).

## Exhaustive route table (712 routes, grouped by domain)

Legend — **Wrapper**: middleware observed on the exported handlers (`inline` = direct
`getAuthUser`/`requireAuth`/`verifyToken` call inside the handler). **Scope**: ownership
model of the resource served. **Status**: per vocabulary above.


### Domain `admin` (51 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/admin/backup/[id]` | GET, POST, DELETE | withSuperAdmin | admin-platform | OK | DB backup lifecycle — super_admin + MFA only |
| `/api/admin/backup` | GET, POST | withSuperAdmin | admin-platform | OK | DB backup/restore — super_admin + MFA only |
| `/api/admin/billing/failed-payments` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/billing` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/billing/webhooks` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/crm/leads` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/crm/overview` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/crm/sales` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/feedback/[id]/comment` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/feedback/[id]` | GET, PATCH | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/feedback/analytics` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/feedback/crashes` | GET, PATCH | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/feedback` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/alert-ack` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/alert-audit` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/alert-test` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/audit` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/autopilot` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/cron-jobs` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/deployment-health` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/events/[id]` | PATCH | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/events` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/integrations/[provider]/action` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/integrations` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/metrics` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/overview` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/retry` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/system-health` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/users/[id]/support-context` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/operations/workflows` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/overview` | GET | withSuperAdmin | admin-platform | OK | Platform-wide aggregates across ALL tenants; super_admin + MFA |
| `/api/admin/rbac/assign` | POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/rbac/roles` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/refund` | POST | withSuperAdmin | admin-platform | OK | Cross-tenant refund — super_admin + MFA only |
| `/api/admin/security/access-review` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/audit/[id]` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/audit` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/audit/verify-integrity` | POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/config-changes` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/confirmation/confirm` | POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/confirmation/request` | POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/data-inventory` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/events` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/evidence` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/retention` | GET, POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/role-changes` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/suspicious-activity` | GET | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/security/vulnerability-scan` | POST | withPermissionAndMfa | admin-platform | OK |  |
| `/api/admin/support/tickets` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/admin/users/[id]` | GET, PATCH | withSuperAdmin | admin-platform | OK | Role/credit mutations re-checked with granular permissions inside handler |
| `/api/admin/users` | GET | withSuperAdmin | admin-platform | OK | Safe-column projection only (never credential fields) |

### Domain `agents` (10 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/agents/[id]/approvals` | GET | withAuth | user-scoped | OK |  |
| `/api/agents/[id]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/agents/[id]/run` | POST | withAuth | user-scoped | OK |  |
| `/api/agents/[id]/runs/[runId]` | GET | withAuth | user-scoped | OK |  |
| `/api/agents/[id]/runs` | GET | withAuth | user-scoped | OK |  |
| `/api/agents/activity` | GET | withAuth | user-scoped | OK |  |
| `/api/agents/approvals/[id]/decide` | POST | withAuth | workspace | OK |  |
| `/api/agents/approvals` | GET | withAuth | user-scoped | OK |  |
| `/api/agents` | GET, POST | withAuth | workspace | OK |  |
| `/api/agents/system` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `ai` (15 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/ai/analysis/[leadId]` | GET | withAuth | workspace | OK |  |
| `/api/ai/analyze` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/chat/cancel` | DELETE | withAuth | user-scoped | OK |  |
| `/api/ai/chat` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/ai/chat/stream` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/costs` | GET | withDualAuthPermission | user-scoped | OK |  |
| `/api/ai/outreach/generate` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/prompts` | GET, POST | withPermission | user-scoped | OK |  |
| `/api/ai/rag/context` | GET, POST | withPermission | user-scoped | OK |  |
| `/api/ai/rag/ingest-csv` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/rag/ingest-url` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/rag/ingest` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/score` | POST | withAuth | user-scoped | OK |  |
| `/api/ai/usage` | GET | withAuth | user-scoped | OK |  |
| `/api/ai/vector-search` | POST | withPermission | user-scoped | OK |  |

### Domain `analytics` (20 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/analytics/ai` | GET | withAuth | user-scoped | OK |  |
| `/api/analytics/anomalies/[id]` | PATCH | withAuth | user-scoped | OK |  |
| `/api/analytics/anomalies` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/analytics/benchmarks` | GET, POST | withAuth | workspace | OK |  |
| `/api/analytics/billing` | GET | withAuth | user-scoped | OK |  |
| `/api/analytics/formulas/[id]` | GET, POST, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/analytics/formulas` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/analytics/insights/[id]` | PATCH | withAuth | user-scoped | OK |  |
| `/api/analytics/insights` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/analytics/leads` | GET | withAuth | user-scoped | OK |  |
| `/api/analytics/metrics/catalog` | GET | withPermission | user-scoped | OK |  |
| `/api/analytics/metrics/export` | GET | withPermission | workspace | OK |  |
| `/api/analytics/metrics/reconciliation` | GET | withPermission | workspace | OK |  |
| `/api/analytics/metrics` | GET | withPermission | workspace | OK |  |
| `/api/analytics/predictions/[id]` | GET, PATCH | withAuth | user-scoped | OK |  |
| `/api/analytics/predictions` | GET, POST | withAuth | workspace | OK |  |
| `/api/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/analytics/share/[token]` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/analytics/share` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/analytics/workflows` | GET | withAuth | user-scoped | OK |  |

### Domain `audit` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/audit/export` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/audit` | GET | withSuperAdmin | admin-platform | OK |  |

### Domain `auth` (33 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/auth/activity` | GET, POST | verifyToken (inline) | user-scoped | OK |  |
| `/api/auth/callback/google` | GET, POST | none (public) | public | PUBLIC_BY_DESIGN | OAuth callback; state-validated |
| `/api/auth/config` | GET | none (public) | public | PUBLIC_BY_DESIGN | Public auth configuration descriptor |
| `/api/auth/debug` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/auth/diagnostic` | GET | dev-only gate | dev-gated | PUBLIC_BY_DESIGN | Dev-gated read-only env fingerprints (never full secrets) |
| `/api/auth/email-diagnostic` | GET | CRON_SECRET | cron-secret | OK |  |
| `/api/auth/forgot-password` | POST | none (public) | public | PUBLIC_BY_DESIGN | Password reset request; rate-limited; no account enumeration |
| `/api/auth/google/callback` | GET | none (public) | public | PUBLIC_BY_DESIGN | Google OAuth callback; state-validated |
| `/api/auth/google/redirect-uri` | GET | none (public) | public | PUBLIC_BY_DESIGN | Reports configured redirect URI |
| `/api/auth/google/relay` | GET | dev-only gate | dev-gated | PUBLIC_BY_DESIGN | Verifies short-lived signed relay JWT (60 s) |
| `/api/auth/google` | GET | none (public) | public | PUBLIC_BY_DESIGN | Initiates Google OAuth; signs state |
| `/api/auth/google/state` | GET | dev-only gate | dev-gated | PUBLIC_BY_DESIGN | Dev-gated OAuth state signer |
| `/api/auth/magic-link/request` | POST | none (public) | public | PUBLIC_BY_DESIGN | Magic-link request; rate-limited |
| `/api/auth/magic-link/verify` | GET, POST | none (public) | public | PUBLIC_BY_DESIGN | Token-verified magic-link consumption |
| `/api/auth/me` | GET | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/auth/mfa/confirm` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/auth/mfa/disable` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/auth/mfa/setup` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/auth/mfa/verify` | POST | verifyToken (inline) | workspace | OK |  |
| `/api/auth/otp/request` | POST | none (public) | public | PUBLIC_BY_DESIGN | OTP request; rate-limited |
| `/api/auth/otp/verify` | POST | none (public) | public | PUBLIC_BY_DESIGN | OTP verification |
| `/api/auth/refresh` | POST | verifyToken (inline) | workspace | OK |  |
| `/api/auth/resend-verification` | POST | none (public) | public | PUBLIC_BY_DESIGN | Email re-verification request |
| `/api/auth/reset-password` | POST | none (public) | public | PUBLIC_BY_DESIGN | Reset-token-verified password set |
| `/api/auth/security/alerts` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/auth/security/devices` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/auth/security/lock-status` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/auth/session-status` | GET | verifyToken (inline) | user-scoped | OK |  |
| `/api/auth/set-password` | POST | none (public) | public | PUBLIC_BY_DESIGN | Post-signup/invite password set |
| `/api/auth/signin` | POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/auth/signout` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/auth/signup` | POST | none (public) | public | PUBLIC_BY_DESIGN | Registration |
| `/api/auth/verify-email` | POST | none (public) | public | PUBLIC_BY_DESIGN | Verification token consumption |

### Domain `autonomous-outreach` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/autonomous-outreach/dispatch` | POST | withAuth | user-scoped | OK |  |
| `/api/autonomous-outreach/generate` | POST | withAuth | user-scoped | OK |  |

### Domain `autonomous` (8 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/autonomous/campaign/[campaignId]` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/campaign/list` | GET | withAuth | user-scoped | OK |  |
| `/api/autonomous/campaign/parse` | POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/campaign` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/classify-reply` | POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/pipeline/move` | POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/research` | POST | withAuth | user-scoped | OK |  |
| `/api/autonomous/send-outreach` | POST | withAuth | user-scoped | OK |  |

### Domain `autopilot` (10 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/autopilot/[id]/cancel-run` | POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/[id]/resume-run` | POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/[id]/retry-run` | POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/[id]` | GET, PATCH, DELETE | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/[id]/run` | POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/[id]/runs/[runId]/activity` | GET | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/countries` | GET | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot/niches` | GET, POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/autopilot` | GET, POST | withDualAuthPermission | workspace | OK |  |
| `/api/autopilot/workflows` | GET | withDualAuthPermission | user-scoped | OK |  |

### Domain `billing` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/billing/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/billing/history` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/billing/invoices/[invoiceId]/download` | GET | withAuth | user-scoped | OK |  |
| `/api/billing/plan-comparison` | GET | withAuth | user-scoped | OK |  |
| `/api/billing/plan-transitions` | GET | withAuth | user-scoped | OK |  |
| `/api/billing/recovery` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `business-profiles` (5 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/business-profiles/[id]/research` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/business-profiles/[id]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/business-profiles/[id]/web-properties/[webPropertyId]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/business-profiles/[id]/web-properties` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/business-profiles` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `business-units` (7 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/business-units/[id]/members` | GET, POST, DELETE | withAuth | workspace | OK |  |
| `/api/business-units/[id]/rollup` | POST | withAuth | user-scoped | OK |  |
| `/api/business-units/[id]` | GET, PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/business-units/reports/[reportId]/compute` | POST | withAuth | user-scoped | OK |  |
| `/api/business-units/reports/[reportId]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/business-units/reports` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/business-units` | GET, POST | withAuth | workspace | OK |  |

### Domain `calendar` (13 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/calendar/[eventId]` | PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/calendar/ai-book` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/availability` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/callback` | GET | none (public) | public | PUBLIC_BY_DESIGN | Google Calendar OAuth callback; HMAC state embeds user |
| `/api/calendar/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/disconnect` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/events/[id]` | PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/calendar/events` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/calendar/intelligence` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/reminders` | GET | withAuth | user-scoped | OK |  |
| `/api/calendar/watch` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/calendar/watch/stop` | POST | withAuth | user-scoped | OK |  |
| `/api/calendar/webhook` | POST | none (public) | public | PUBLIC_BY_DESIGN | Google channel notification; `x-goog-channel-token` verified |

### Domain `campaigns` (9 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/campaigns/[id]/advance` | POST | withAuth | workspace | OK |  |
| `/api/campaigns/[id]/enroll` | POST | withAuth | workspace | OK |  |
| `/api/campaigns/[id]/memberships/[membershipId]/approve` | POST | withAuth | workspace | OK |  |
| `/api/campaigns/[id]/memberships` | GET | withAuth | workspace | OK |  |
| `/api/campaigns/[id]` | GET, PATCH | withAuth | workspace | OK |  |
| `/api/campaigns/[id]/steps` | GET | withAuth | workspace | OK |  |
| `/api/campaigns` | GET, POST | withAuth | workspace | OK |  |
| `/api/campaigns/suppression/[entryId]` | DELETE | withAuth | workspace | OK |  |
| `/api/campaigns/suppression` | GET, POST | withAuth | workspace | OK |  |

### Domain `chat-sessions` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/chat-sessions` | GET, POST | withPermission | user-scoped | OK |  |

### Domain `company-research` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/company-research` | POST | withAuth | user-scoped | OK |  |

### Domain `competitor` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/competitor/[id]` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/competitor` | GET, POST | withDualAuthPermission | workspace | OK |  |

### Domain `competitors` (13 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/competitors/[id]/compare` | POST | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/insights` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/opportunities` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/pricing` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/reviews` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/seo` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/snapshots` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/social` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/[id]/website` | GET | withAuth | user-scoped | OK |  |
| `/api/competitors/analyze` | POST | withAuth | user-scoped | OK |  |
| `/api/competitors/discover` | POST | withAuth | user-scoped | OK |  |
| `/api/competitors` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `connected-accounts` (5 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/connected-accounts/[id]/disconnect` | POST | withAuth | user-scoped | OK |  |
| `/api/connected-accounts/[id]/validate` | POST | withAuth | user-scoped | OK |  |
| `/api/connected-accounts/catalog` | GET | none (public) | public | PUBLIC_BY_DESIGN | Static integration catalog; no PII |
| `/api/connected-accounts/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/connected-accounts` | GET | withAuth | user-scoped | OK |  |

### Domain `credits` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/credits/autopilot-estimate` | GET, POST | withAuth | workspace | OK |  |
| `/api/credits/consumption` | GET | withAuth | workspace | OK |  |
| `/api/credits/explain` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/credits/history` | GET | withPermission | user-scoped | OK |  |
| `/api/credits/provider-spend` | GET | withAuth | user-scoped | OK |  |
| `/api/credits` | GET, POST | withPermission | user-scoped | OK |  |

### Domain `crm` (18 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/crm/companies/[id]/leads` | POST, DELETE | withAuth | user-scoped | OK |  |
| `/api/crm/companies/[id]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/crm/companies` | GET, POST | withAuth | workspace | OK |  |
| `/api/crm/custom-fields/[id]` | PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/crm/custom-fields` | GET, POST | withAuth | workspace | OK |  |
| `/api/crm/custom-fields/values` | GET, PUT | withAuth | workspace | OK |  |
| `/api/crm/history/lead/[leadId]` | GET | withAuth | workspace | OK |  |
| `/api/crm/history/pipeline` | GET | withAuth | workspace | OK |  |
| `/api/crm/leads/bulk` | POST | withAuth | user-scoped | OK |  |
| `/api/crm/leads/dedupe` | GET | withAuth | workspace | OK |  |
| `/api/crm/leads/export` | GET | withAuth | user-scoped | OK |  |
| `/api/crm/leads/import` | POST | withAuth | workspace | OK |  |
| `/api/crm/leads/merge` | POST | withAuth | user-scoped | OK |  |
| `/api/crm/saved-views/[id]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/crm/saved-views` | GET, POST | withAuth | workspace | OK |  |
| `/api/crm/stages/[id]` | PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/crm/stages/assign` | POST | withAuth | workspace | OK |  |
| `/api/crm/stages` | GET, POST | withAuth | workspace | OK |  |

### Domain `cron` (14 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/cron/autonomous-outreach` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/autopilot-scheduler` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/credit-renewal` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/end-of-period` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/expire-api-keys` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/hot-lead-scan` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/meeting-reminders` | GET, POST | CRON_SECRET | cron-secret | OK | POST delegates to GET (CRON_SECRET verified) |
| `/api/cron/payment-reconciliation` | GET | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/process-gmail-replies` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/process-sequences` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/renew-subscriptions` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/sdr-cycle` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/sequence-processing` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/cron/workflow-scheduler` | POST | CRON_SECRET | cron-secret | OK |  |

### Domain `custom-objects` (15 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/custom-objects/[id]/fields/[fieldId]` | PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/fields` | GET, POST | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/links/[linkId]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/links/[linkId]/values` | GET, POST, DELETE | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/links` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/records/[recordId]` | GET, PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/records` | GET, POST | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]` | GET, PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/segments/[segmentId]/preview` | GET | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/segments/[segmentId]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/segments` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/custom-objects/[id]/workflow-rules/[ruleId]` | GET, PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/workflow-rules` | GET, POST | withAuth | workspace | OK |  |
| `/api/custom-objects/[id]/workflow-rules/runs` | GET | withAuth | workspace | OK |  |
| `/api/custom-objects` | GET, POST | withAuth | workspace | OK |  |

### Domain `dashboard` (50 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/dashboard/account-growth` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/activities` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/ai-copilot` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/dashboard/audit-logs` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/automation-rules` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/budget` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/campaigns` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/churn-risk` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/client-onboarding` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/competitors` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/compliance-security` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/contacts` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/credit-usage` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/custom-alerts` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/data-quality` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/deal-pipeline` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/deal-risk` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/deals-performance` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/document-collaboration` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/email-performance` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/email-templates` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/engagement-scores` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/executive-summary` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/exports` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/funnel-velocity` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/goals` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/integration-health` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/lead-activities` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/lead-scoring` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/lead-sources` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/market-analysis` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/meetings` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/messaging` | GET | withAuth | workspace | OK |  |
| `/api/dashboard/notifications` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/performance-benchmark` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/pipeline-forecast` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/pipeline-health` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/revenue-forecast` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/revenue-waterfall` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/sales-playbook` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/search` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/settings` | GET | withAuth | workspace | OK |  |
| `/api/dashboard/tasks` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/team-leaderboard` | GET | withAuth | workspace | OK |  |
| `/api/dashboard/team-workload` | GET | withAuth | workspace | OK |  |
| `/api/dashboard/telegram` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/territory-map` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/weekly-digest` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/whatsapp` | GET | withAuth | user-scoped | OK |  |
| `/api/dashboard/workflow-analytics` | GET | withAuth | user-scoped | OK |  |

### Domain `deals` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/deals/[id]` | PATCH | withAuth | workspace | OK |  |
| `/api/deals` | GET | withPermission | user-scoped | OK |  |

### Domain `discovery` (5 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/discovery/leads` | GET | withAuth | user-scoped | OK |  |
| `/api/discovery/parse-intent` | POST | withAuth | user-scoped | OK |  |
| `/api/discovery/sources` | GET | withAuth | user-scoped | OK |  |
| `/api/discovery/start` | POST | withAuth | user-scoped | OK |  |
| `/api/discovery/status` | GET | withAuth | user-scoped | OK |  |

### Domain `email-verification` (3 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/email-verification/bulk/[jobId]` | GET | withAuth | user-scoped | OK |  |
| `/api/email-verification/bulk` | GET, POST | withAuth | workspace | OK |  |
| `/api/email-verification/verify` | GET, POST | withAuth | workspace | OK |  |

### Domain `email` (12 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/email/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/email/bounces` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/email/deliverability/campaign-health` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/email/deliverability/domains` | GET | withAuth | user-scoped | OK |  |
| `/api/email/deliverability/warmup/[mailboxId]/exchanges` | POST | withAuth | workspace | OK |  |
| `/api/email/deliverability/warmup/[mailboxId]` | GET, PATCH | withAuth | workspace | OK |  |
| `/api/email/deliverability/warmup/[mailboxId]/transitions` | POST | withAuth | workspace | OK |  |
| `/api/email/deliverability/warmup/providers` | GET, POST | withAuth | workspace | OK |  |
| `/api/email/deliverability/warmup` | GET, POST | withAuth | workspace | OK |  |
| `/api/email/schedule` | GET, POST, DELETE | withAuth | user-scoped | OK |  |
| `/api/email/tracking/click/[id]` | GET | none (public) | public | PUBLIC_BY_DESIGN | Click-tracking redirect; URL is server-stored per tracking id |
| `/api/email/tracking/open/[id]` | GET | none (public) | public | PUBLIC_BY_DESIGN | 1×1 tracking pixel |

### Domain `entitlements` (3 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/entitlements/check-credits` | POST | withAuth | user-scoped | OK |  |
| `/api/entitlements/quota` | GET | withAuth | user-scoped | OK |  |
| `/api/entitlements` | GET | withAuth | user-scoped | OK |  |

### Domain `events` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/events/ai` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/events/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/events/messages` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/events/notifications` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/events/payments` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/events/workflows` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |

### Domain `export` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/export/preview` | GET | withAuth | user-scoped | OK | withAuth; preview data |
| `/api/export` | GET | withFeature|withCredits | user-scoped | OK | `withFeature(data_export)` + `withCredits` (5 credits) + rate limit; all queries userId-scoped |

### Domain `feedback` (5 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/feedback/[id]/comment` | POST | withAuth | user-scoped | OK |  |
| `/api/feedback/[id]` | GET | withAuth | user-scoped | OK |  |
| `/api/feedback/crash` | POST | none (public) | public | PUBLIC_BY_DESIGN | Crash reporter; IP rate-limited (50/hr); must work pre-auth |
| `/api/feedback/retry-emails` | GET, POST | withSuperAdmin | admin-platform | OK | CRON_SECRET bearer OR withSuperAdmin; GET delegates to POST |
| `/api/feedback` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `gap-analysis` (3 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/gap-analysis/remediation` | GET | withAuth | user-scoped | OK |  |
| `/api/gap-analysis` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/gap-analysis/score` | GET | withAuth | user-scoped | OK |  |

### Domain `gdpr` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/gdpr/consent` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/gdpr/delete` | POST | withAuth | user-scoped | OK |  |
| `/api/gdpr/dpa` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/gdpr/export` | GET | withAuth | workspace | OK |  |
| `/api/gdpr/policies` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/gdpr/retention` | GET, POST | withSuperAdmin|withAuth | admin-platform | OK |  |

### Domain `gmail` (22 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/gmail/accounts` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/callback` | GET | none (public) | public | PUBLIC_BY_DESIGN | Gmail OAuth callback; state-validated |
| `/api/gmail/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/disconnect` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/draft` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/inbox` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/jobs/process` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/outreach-to-draft` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/process-replies` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/process-replies/status` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/pubsub/setup` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/pubsub/webhook` | GET, POST | none (public) | public | PUBLIC_BY_DESIGN | PubSub push; token-verified |
| `/api/gmail/reply-intelligence` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/reply` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/send` | POST | withAuth | workspace | OK |  |
| `/api/gmail/status` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/sync` | POST | withAuth | user-scoped | OK |  |
| `/api/gmail/thread/[id]` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/threads` | GET | withAuth | user-scoped | OK |  |
| `/api/gmail/tracking/click` | GET | none (public) | public | PUBLIC_BY_DESIGN | Click redirect. **FINDING W1A-F1 — open redirect** (§Findings) |
| `/api/gmail/tracking/pixel/[messageId]` | GET | none (public) | public | PUBLIC_BY_DESIGN | Tracking pixel |
| `/api/gmail/unsubscribe` | GET | none (public) | public | PUBLIC_BY_DESIGN | Token-verified one-click unsubscribe |

### Domain `health` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/health/database` | GET | none (public) | public | PUBLIC_BY_DESIGN | DB health (no data rows) |
| `/api/health/detailed` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/health/live` | GET | none (public) | public | PUBLIC_BY_DESIGN | Liveness |
| `/api/health/ready` | GET | none (public) | public | PUBLIC_BY_DESIGN | Readiness |
| `/api/health` | GET | none (public) | public | PUBLIC_BY_DESIGN | Liveness descriptor |
| `/api/health/synthetic` | GET | withSuperAdmin | admin-platform | OK |  |

### Domain `hot-leads` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/hot-leads/detect` | POST | withAuth | user-scoped | OK |  |
| `/api/hot-leads/feed` | GET | withAuth | user-scoped | OK |  |

### Domain `insights` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/insights` | GET | withDualAuthPermission | workspace | OK |  |

### Domain `integrations` (25 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/integrations/ai-providers/executions` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/ai-providers/models` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/ai-providers` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/integrations/ai-providers/validate` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/apollo/validate` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/conflicts/[id]/resolve` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/connections/[id]/conflicts` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/connections/[id]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/integrations/connections/[id]/sync` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/integrations/connections/[id]/test` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/connections` | GET, POST | withAuth | workspace | OK |  |
| `/api/integrations/connectors` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/gmail/connect` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/gmail/revoke` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/gmail` | GET, POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/integrations/google/callback` | GET | none (public) | public | PUBLIC_BY_DESIGN | Google OAuth callback; HMAC state embeds userId |
| `/api/integrations/google/connect` | GET | withAuth | user-scoped | OK |  |
| `/api/integrations/google/disconnect` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/hunter/domain-search` | POST | withAuth | workspace | OK |  |
| `/api/integrations/telegram/disconnect` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/telegram/generate-code` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/telegram` | GET, POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/integrations/whatsapp` | GET, POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/integrations/whatsapp/send-otp` | POST | withAuth | user-scoped | OK |  |
| `/api/integrations/whatsapp/verify-otp` | POST | withAuth | user-scoped | OK |  |

### Domain `lead-discovery` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/lead-discovery` | GET, POST | withAuth | user-scoped | OK | GET returns provider configuration flags only; POST is withAuth |

### Domain `leads` (32 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/leads/[id]/activities` | GET, POST | withAuth | workspace | OK |  |
| `/api/leads/[id]/analyze-website` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]/analyze` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]/communications` | GET, POST | withAuth | workspace | OK |  |
| `/api/leads/[id]/deals` | GET, POST | withAuth | workspace | OK |  |
| `/api/leads/[id]/enrich` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]/explain-scores` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]/move-stage` | POST | withAuth | workspace | OK |  |
| `/api/leads/[id]/notes` | GET, POST | withAuth | workspace | OK |  |
| `/api/leads/[id]/outreach` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]/reminders` | GET, POST, PATCH | withAuth | workspace | OK |  |
| `/api/leads/[id]/research` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/[id]` | GET, PUT, PATCH, DELETE | withAuth | workspace | OK | PATCH delegates to withAuth-wrapped PUT |
| `/api/leads/ai-scores` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/leads/compare` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/leads/discover` | POST | withAuth | workspace | OK |  |
| `/api/leads/discover/status/[jobId]` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/discover/suggestions` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/export` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/gap-analysis` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/leads/hot-leads` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/hot` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/hot/scan` | POST | withAuth | user-scoped | OK |  |
| `/api/leads/hot/stats` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/import` | POST | withAuth | workspace | OK |  |
| `/api/leads/merge` | POST | withAuth | workspace | OK |  |
| `/api/leads/proxy-pool` | GET, POST, DELETE | withSuperAdmin | admin-platform | OK |  |
| `/api/leads/reply-intelligence` | GET, POST | withAuth | workspace | OK |  |
| `/api/leads` | GET, POST | withDualAuthPermission | workspace | OK |  |
| `/api/leads/scraping-metrics` | GET | withAuth | user-scoped | OK |  |
| `/api/leads/search` | GET | withAuth | workspace | OK |  |
| `/api/leads/stats` | GET | withAuth | user-scoped | OK |  |

### Domain `mcp` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/mcp` | GET, POST | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK | POST via `withApiKey` (JSON-RPC, read-only scope); GET unsupported |

### Domain `meetings` (27 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/meetings/[id]/action-items` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/agenda` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/approve` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/complete` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/extract-actions` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/follow-up-email` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/follow-up` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/intelligence/extract` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/intelligence/follow-ups` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/intelligence/pipeline-update` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/intelligence` | GET, PUT | withAuth | workspace | OK |  |
| `/api/meetings/[id]/objections` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/prep` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/reschedule` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/sentiment` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/[id]/status` | PATCH | withAuth | user-scoped | OK |  |
| `/api/meetings/approve` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/check-availability` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/detect-intent` | POST | withAuth | user-scoped | OK |  |
| `/api/meetings/pending-approvals` | GET | withAuth | user-scoped | OK |  |
| `/api/meetings/reminders/process` | POST | CRON_SECRET | cron-secret | OK |  |
| `/api/meetings/reminders` | GET, POST, PATCH | withAuth | user-scoped | OK |  |
| `/api/meetings` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/meetings/settings` | GET, PUT | withAuth | user-scoped | OK |  |
| `/api/meetings/stats` | GET | withAuth | user-scoped | OK |  |
| `/api/meetings/suggest-slots` | POST | withAuth | user-scoped | OK |  |

### Domain `messages` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/messages/[id]` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/messages` | GET | withAuth | user-scoped | OK |  |

### Domain `messaging` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/messaging/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/messaging/broadcasts/[id]` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/messaging/broadcasts` | GET, POST | withDualAuthPermission | workspace | OK |  |
| `/api/messaging/media/[id]` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/messaging/templates/[id]` | GET, POST, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/messaging/templates` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `metrics` (3 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/metrics/dashboard` | GET | withAdmin | admin-platform | OK | `withAdmin` with role-scoped payload: tenant admins get account-scoped data only; super_admin sees platform |
| `/api/metrics` | GET | withSuperAdmin | admin-platform | OK |  |
| `/api/metrics/scrape` | GET | none (public) | ops-token | PUBLIC_BY_DESIGN | Prometheus scrape; bearer `METRICS_SCRAPE_TOKEN` (fail-closed in prod; open in dev only) |

### Domain `notifications` (8 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/notifications/[id]/read` | PATCH | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/notifications/[id]` | PATCH, DELETE | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/notifications/archive` | POST | withAuth | user-scoped | OK |  |
| `/api/notifications/mark-read` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/notifications/push/subscribe` | POST | withAuth | user-scoped | OK |  |
| `/api/notifications/push/vapid-keys` | GET | none (public) | public | PUBLIC_BY_DESIGN | Public VAPID key material only |
| `/api/notifications/read` | POST | withAuth | user-scoped | OK |  |
| `/api/notifications` | GET, PATCH | getAuthUser/requireAuth (inline) | user-scoped | OK |  |

### Domain `onboarding` (4 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/onboarding/adoption` | GET | withAuth | workspace | OK |  |
| `/api/onboarding/education` | GET | withAuth | user-scoped | OK |  |
| `/api/onboarding/feedback` | POST | withAuth | user-scoped | OK |  |
| `/api/onboarding/guide` | GET, POST | withAuth | workspace | OK |  |

### Domain `ops` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/ops/alerts/webhook` | GET, POST | none (public) | public | PUBLIC_BY_DESIGN | Alertmanager webhook; bearer `OPS_ALERT_WEBHOOK_TOKEN`, constant-time compare |

### Domain `outreach` (8 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/outreach/autonomous` | POST | withAuth | user-scoped | OK |  |
| `/api/outreach/autonomy-status` | GET, PUT | withAuth | user-scoped | OK |  |
| `/api/outreach/batch` | POST | withAuth | user-scoped | OK |  |
| `/api/outreach/enroll` | POST | withAuth | user-scoped | OK |  |
| `/api/outreach/execute` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/outreach/messages` | GET | withAuth | user-scoped | OK |  |
| `/api/outreach` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/outreach/send` | POST | withAuth | user-scoped | OK |  |

### Domain `payments` (31 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/payments/cancel` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/config-status` | GET | withAdmin | admin-platform | OK | `withAdmin` — tenant owner/admin may read provider config status |
| `/api/payments/confirm-payment` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/confirm` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/create-checkout-session` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/create-order` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/create-stripe-session` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/credit-addons` | GET, POST | withAuth | user-scoped | OK | GET returns public static catalog; POST is withAuth |
| `/api/payments/history` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/invoice/[id]` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/invoices/[id]/download` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/invoices/[id]` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/invoices/generate` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/invoices/resend-email` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/invoices` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/preview` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/process-billing` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/payments/provider-status` | GET | none (public) | public | PUBLIC_BY_DESIGN | Static provider availability |
| `/api/payments/razorpay/verify` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/refund` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/payments/retry` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/sse` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/status` | GET | withAuth | user-scoped | OK |  |
| `/api/payments/stripe-portal` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/stripe-success` | GET | none (public) | public | PUBLIC_BY_DESIGN | Post-checkout return URL (session-bound) |
| `/api/payments/validate-coupon` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/verify-session` | GET, POST | withAuth | user-scoped | OK | GET/POST delegate to withAuth-wrapped handler |
| `/api/payments/verify` | POST | withAuth | user-scoped | OK |  |
| `/api/payments/webhook-replay` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/payments/webhook/razorpay` | POST | webhook signature/token | webhook-secret | OK |  |
| `/api/payments/webhook/stripe` | POST | webhook signature/token | webhook-secret | OK |  |

### Domain `pipeline` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/pipeline` | GET | withAuth | user-scoped | OK |  |

### Domain `prospecting` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/prospecting/offer-profile` | GET, PUT | withAuth | user-scoped | OK |  |
| `/api/prospecting/pipeline/run` | POST | withAuth | user-scoped | OK |  |
| `/api/prospecting/pipeline/send-email` | POST | withAuth | user-scoped | OK |  |
| `/api/prospecting/pipeline/status` | GET | withAuth | user-scoped | OK |  |
| `/api/prospecting/research-batch` | POST | withAuth | user-scoped | OK |  |
| `/api/prospecting/research-batch/status` | GET | withAuth | user-scoped | OK |  |

### Domain `realtime` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/realtime/recover` | POST | withAuth | workspace | OK |  |
| `/api/realtime/status` | GET | none (public) | public | PUBLIC_BY_DESIGN | Aggregated connection counters only |

### Domain `reminders` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/reminders` | GET | withPermission | user-scoped | OK |  |

### Domain `reply-handler` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/reply-handler` | POST | withAuth | user-scoped | OK |  |

### Domain `reply-intel` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/reply-intel/process` | POST | withAuth | user-scoped | OK |  |

### Domain `reply-intelligence` (4 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/reply-intelligence/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/reply-intelligence/analyze` | POST | withAuth | user-scoped | OK |  |
| `/api/reply-intelligence/buying-signals` | GET | withAuth | user-scoped | OK |  |
| `/api/reply-intelligence/classify` | POST | withAuth | workspace | OK |  |

### Domain `reports` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/reports/[id]/execute` | POST | withAuth | user-scoped | OK | Service enforces `report.userId === user.id` (fail-closed) |
| `/api/reports/[id]/export` | GET | withAuth | user-scoped | OK | Service enforces owner-only (`isPublic` defaults false, not API-settable) |
| `/api/reports/[id]` | GET, DELETE | withAuth | user-scoped | OK | Ownership verified; DELETE uses conditional predicate `{ id, userId }` |
| `/api/reports/[id]/schedule` | POST, DELETE | withAuth | user-scoped | OK | Service enforces owner-only schedule mutations |
| `/api/reports` | GET, POST | withAuth | workspace | OK | List/create userId-scoped; orgId recorded on create |
| `/api/reports/templates` | GET | withAuth | user-scoped | OK |  |

### Domain `root` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api` | GET | none (public) | public | PUBLIC_BY_DESIGN | Service descriptor; endpoint list only |

### Domain `sales-assistant` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/sales-assistant` | POST | withPermission | user-scoped | OK |  |

### Domain `sdr` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/sdr` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `sentry` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/sentry` | POST | none (public) | public | PUBLIC_BY_DESIGN | Sentry envelope tunnel; DSN host validated |

### Domain `sequences` (13 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/sequences/[id]/enroll` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/[id]/pause` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/[id]/resume` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/[id]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/sequences/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/sequences/create` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/enroll` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/enrollments/[id]` | GET, POST, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/sequences/list` | GET | withAuth | user-scoped | OK |  |
| `/api/sequences/pause` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences/process` | POST | withSuperAdmin | admin-platform | OK |  |
| `/api/sequences/resume` | POST | withAuth | user-scoped | OK |  |
| `/api/sequences` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `settings` (50 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/settings/2fa/disable` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/2fa/setup` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/2fa/status` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/2fa/verify` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/account/delete-request` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/account/export-download` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK | Token SHA-256 hash + ownership + expiry + constant-time compare |
| `/api/settings/account/export-request` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/api-keys/[id]/revoke` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/api-keys/[id]/rotate` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/api-keys/[id]` | PATCH, DELETE | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/api-keys/analytics` | GET | withAuth | user-scoped | OK |  |
| `/api/settings/api-keys/docs` | GET | withAuth | user-scoped | OK |  |
| `/api/settings/api-keys` | GET, POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/appearance` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/audit-log` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/autonomy-mode` | GET, PATCH | withAuth | user-scoped | OK |  |
| `/api/settings/avatar` | POST, DELETE | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/checklist` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/clear-data` | POST | withAuth | user-scoped | OK |  |
| `/api/settings/delete-account` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/developer-access` | GET, PATCH | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/export` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/integrations` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/integrations/telegram/link` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/integrations/whatsapp/confirm` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/integrations/whatsapp/verify` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/login-history` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/meeting-provider` | GET, PATCH | withAuth | user-scoped | OK |  |
| `/api/settings/notifications` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/onboarding` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/org/branding` | GET, PUT | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/org/create` | POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/org/invites/[id]` | GET, POST, DELETE | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/org/invites` | GET, POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/org` | GET, POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/org/white-label` | GET, PUT | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/password/request-otp` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/password` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/personal-context` | GET, PUT | withAuth | user-scoped | OK |  |
| `/api/settings/profile` | GET, PUT | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/provider-budgets` | GET, PUT | withAuth | workspace | OK |  |
| `/api/settings/provider-credentials/[provider]` | DELETE | withAuth | workspace | OK |  |
| `/api/settings/provider-credentials/[provider]/test` | POST | withAuth | workspace | OK |  |
| `/api/settings/provider-credentials` | GET, PUT | withAuth | workspace | OK |  |
| `/api/settings/sessions/[id]` | DELETE | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/sessions/revoke-all` | POST | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/sessions` | GET | getAuthUser/requireAuth (inline) | user-scoped | OK |  |
| `/api/settings/team/accept` | POST | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/team/invite/[id]` | DELETE | getAuthUser/requireAuth (inline) | workspace | OK |  |
| `/api/settings/team/invite` | GET, POST | getAuthUser/requireAuth (inline) | workspace | OK |  |

### Domain `social` (8 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/social/connections/[connectionId]` | GET, PATCH | withAuth | workspace | OK |  |
| `/api/social/connections` | GET, POST | withAuth | workspace | OK |  |
| `/api/social/drafts/[id]` | GET, PATCH | withAuth | user-scoped | OK |  |
| `/api/social/drafts` | GET, POST | withAuth | workspace | OK |  |
| `/api/social/external-actions/[actionId]/approve` | POST | withAuth | workspace | OK |  |
| `/api/social/external-actions/[actionId]/execute` | POST | withAuth | workspace | OK |  |
| `/api/social/external-actions/[actionId]` | GET | withAuth | workspace | OK |  |
| `/api/social/external-actions` | GET, POST | withAuth | workspace | OK |  |

### Domain `subscriptions` (8 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/subscriptions/cancel` | POST | withAuth | user-scoped | OK |  |
| `/api/subscriptions/check-eligibility` | POST | withAuth | user-scoped | OK |  |
| `/api/subscriptions/current` | GET | withAuth | user-scoped | OK |  |
| `/api/subscriptions/downgrade-preview` | POST | withAuth | user-scoped | OK |  |
| `/api/subscriptions/entitlements` | GET | withAuth | user-scoped | OK |  |
| `/api/subscriptions/trial` | GET | withAuth | user-scoped | OK |  |
| `/api/subscriptions/upgrade-preview` | POST | withAuth | user-scoped | OK |  |
| `/api/subscriptions/usage` | GET | withPermission | user-scoped | OK |  |

### Domain `support` (7 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/support/diagnostics` | GET, POST | withAuth | workspace | OK |  |
| `/api/support/kb/articles/[slug]/feedback` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/support/kb/articles/[slug]` | GET | none (public) | public | PUBLIC_BY_DESIGN | Public knowledge base article |
| `/api/support/kb/articles` | GET | none (public) | public | PUBLIC_BY_DESIGN | Public knowledge base |
| `/api/support/tickets/[id]/messages` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/support/tickets/[id]` | GET, PATCH | withAuth | user-scoped | OK |  |
| `/api/support/tickets` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `team` (5 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/team/[id]` | PATCH, DELETE | withAuth | workspace | OK |  |
| `/api/team/invite/[token]` | GET, POST | withAuth | workspace | OK | GET is token-capability preview (org name only); POST (accept) is withAuth |
| `/api/team/invite/revoke/[id]` | DELETE | withPermission | user-scoped | OK |  |
| `/api/team` | GET, POST | withAuth | workspace | OK |  |
| `/api/team/transfer-ownership` | POST | withAuth | workspace | OK |  |

### Domain `telegram` (4 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/telegram/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/telegram/send` | POST | withAuth | user-scoped | OK |  |
| `/api/telegram/status` | GET | withAuth | user-scoped | OK |  |
| `/api/telegram/webhook` | POST | webhook signature/token | webhook-secret | OK | `x-telegram-bot-api-secret-token` verified |

### Domain `templates` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/templates` | GET, POST | withAuth | user-scoped | OK |  |

### Domain `v1/deals` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/v1/deals/[id]` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |
| `/api/v1/deals` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |

### Domain `v1/leads` (3 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/v1/leads/[id]/activities` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |
| `/api/v1/leads/[id]` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |
| `/api/v1/leads` | GET, POST | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |

### Domain `v1/meetings` (2 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/v1/meetings/[id]` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |
| `/api/v1/meetings` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |

### Domain `v1/workspace` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/v1/workspace` | GET | withApiKey(v1/mcp) | api-key (tenant-bound key) | OK |  |

### Domain `webhooks` (4 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/webhooks/endpoints/[id]/replay` | POST | withAuth | user-scoped | OK |  |
| `/api/webhooks/endpoints/[id]/rotate-secret` | POST | withAuth | user-scoped | OK |  |
| `/api/webhooks/endpoints/[id]` | GET, PATCH, DELETE | withAuth | user-scoped | OK |  |
| `/api/webhooks/endpoints` | GET, POST | withAuth | workspace | OK |  |

### Domain `website-score` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/website-score` | POST | withAuth | user-scoped | OK |  |

### Domain `whatsapp` (6 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/whatsapp/meta/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/whatsapp/meta/send` | POST | withAuth | user-scoped | OK |  |
| `/api/whatsapp/meta/webhook` | GET, POST | none (public) | public | PUBLIC_BY_DESIGN | Meta webhook; `X-Hub-Signature-256` verified |
| `/api/whatsapp/twilio/connect` | POST | withAuth | user-scoped | OK |  |
| `/api/whatsapp/twilio/send` | POST | withAuth | user-scoped | OK |  |
| `/api/whatsapp/twilio/webhook` | POST | none (public) | public | PUBLIC_BY_DESIGN | Twilio webhook; signature/token verified |

### Domain `workflows` (26 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/workflows/[id]/cancel` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/[id]/duplicate` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/[id]/execute` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/[id]/pause` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/[id]/resume` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/[id]` | GET, PUT, DELETE | withAuth | user-scoped | OK |  |
| `/api/workflows/ai-generate` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/dead-letter/[executionId]` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/dead-letter` | GET, DELETE | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/cancel` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/logs` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/pause` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/replay` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/resume` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]/retry` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/executions/[executionId]` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows/executions` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows/logs` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows/metrics` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows/metrics/timeline` | GET | withAuth | user-scoped | OK |  |
| `/api/workflows` | GET, POST | withDualAuthPermission | user-scoped | OK |  |
| `/api/workflows/templates` | GET, POST | withAuth | user-scoped | OK |  |
| `/api/workflows/trigger` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/validate` | POST | withAuth | user-scoped | OK |  |
| `/api/workflows/webhook/[...path]` | POST | webhook signature/token | webhook-secret | OK |  |
| `/api/workflows/webhook/[id]` | POST | webhook signature/token | webhook-secret | OK |  |

### Domain `workspace` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/workspace/download-source` | GET, POST | withSuperAdmin | admin-platform | OK | Streams `git archive` of tracked files; super_admin + MFA; aborts if any `.env*` is tracked |

### Domain `ws` (1 routes)

| Route | Methods | Wrapper | Scope | Status | Notes |
|---|---|---|---|---|---|
| `/api/ws` | GET, OPTIONS | getAuthUser/requireAuth (inline) | user-scoped | OK | `requireAuth` + origin check; OPTIONS is CORS preflight |

## Tests

- `tests/api/w1a-scope-authorization.test.ts` — characterization tests locking in the
  verified authorization behavior of the W1-A fix domains (admin platform boundary,
  reports ownership, integrations connection ownership, export plan/credit gates).

## Cross-references

- Prior partial coverage matrix: `tests/ROUTE-COVERAGE.csv` (admin-only, 46 rows) — superseded by this document.
- Phase 1 P0-1 evidence: `docs/product/REQUIREMENTS-TRACEABILITY.md`.

