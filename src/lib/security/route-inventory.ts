// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Machine-Readable Route Authorization Inventory
//
// Task W1-A (Mandate §4.1 resource/API classification). Generated from an
// exhaustive scan of every `src/app/api/**/route.ts` handler on branch
// `mega-swarm` @ b2dbb1547f73fd1845af7e5c56a8351c709f367d (712 route
// files, 0 server-action files — this codebase uses API routes
// exclusively; see docs/developer/CONTRIBUTING.md ADR).
//
// Companion human-readable artifact:
//   docs/product/RESOURCE-AUTHORIZATION-INVENTORY.md
//
// STATUS VOCABULARY
//   OK                 — authentication + resource authorization verified
//   PUBLIC_BY_DESIGN   — intentionally unauthenticated (auth flows, health,
//                        tracking pixels, OAuth callbacks, token-verified
//                        webhooks, dev-gated diagnostics)
//   MISSING_AUTHZ      — authenticated access to a foreign/userless resource
//                        (0 findings at inventory time)
//   MISSING_WORKSPACE_SCOPE — authenticated but no tenant predicate
//                        (0 findings at inventory time; verified domains:
//                        admin, reports, integrations, export, connections)
//
// This file is a SECURITY INVENTORY, not a middleware. Routes must still
// be read/verified before relying on these annotations; the source of
// truth for enforcement is each route's own wrapper usage.
// ═══════════════════════════════════════════════════════════════════

/** Authentication/authorization wrapper observed on the route handler. */
export type RouteAuthWrapper =
  | 'withAuth'
  | 'withAdmin'
  | 'withSuperAdmin'
  | 'withPermission'
  | 'withPermissionAndMfa'
  | 'withAllPermissions'
  | 'withDualAuthPermission'
  | 'withDualAuthOnly'
  | 'withBillingRead'
  | 'withBillingWrite'
  | 'withFeature'
  | 'withCredits'
  | 'withApiKey'
  | 'requireAuth'
  | 'verifyToken'
  | 'cronSecret'
  | 'webhookSecret'
  | 'public'
  | 'devOnly';

/** Per-route authorization status. */
export type RouteAuthzStatus =
  | 'OK'
  | 'PUBLIC_BY_DESIGN'
  | 'MISSING_AUTHZ'
  | 'MISSING_WORKSPACE_SCOPE';

/** Resource ownership model served by the route. */
export type RouteScope =
  | 'user'
  | 'workspace'
  | 'admin-platform'
  | 'public'
  | 'cron'
  | 'webhook'
  | 'api-key-tenant'
  | 'ops-token'
  | 'dev-gated';

export interface RouteInventoryEntry {
  /** Route path (Next.js dynamic segments in [brackets]). */
  path: string;
  /** HTTP methods exported by the route file. */
  methods: string[];
  /** Auth wrapper(s) observed on exported handlers. */
  wrappers: RouteAuthWrapper[];
  /** Resource ownership model. */
  scope: RouteScope;
  /** Authorization status at inventory time. */
  status: RouteAuthzStatus;
  /** Free-form note (public-by-design reason, finding reference, etc). */
  notes?: string;
}

/** Exhaustive route authorization inventory (712 routes; grouped by domain). */
export const ROUTE_INVENTORY: RouteInventoryEntry[] = [
  // ─── Domain: admin (51 routes) ───────────────────────────────────
  { path: '/api/admin/backup/[id]', methods: ['GET', 'POST', 'DELETE'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'DB backup lifecycle — super_admin + MFA only' },
  { path: '/api/admin/backup', methods: ['GET', 'POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'DB backup/restore — super_admin + MFA only' },
  { path: '/api/admin/billing/failed-payments', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/billing', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/billing/webhooks', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/crm/leads', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/crm/overview', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/crm/sales', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/feedback/[id]/comment', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/feedback/[id]', methods: ['GET', 'PATCH'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/feedback/analytics', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/feedback/crashes', methods: ['GET', 'PATCH'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/feedback', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/alert-ack', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/alert-audit', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/alert-test', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/audit', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/autopilot', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/cron-jobs', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/deployment-health', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/events/[id]', methods: ['PATCH'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/events', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/integrations/[provider]/action', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/integrations', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/metrics', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/overview', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/retry', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/system-health', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/users/[id]/support-context', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/operations/workflows', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/overview', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform-wide aggregates across all tenants — withSuperAdmin + MFA' },
  { path: '/api/admin/rbac/assign', methods: ['POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/rbac/roles', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/refund', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Cross-tenant refund — super_admin + MFA only' },
  { path: '/api/admin/security/access-review', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/audit/[id]', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/audit', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/audit/verify-integrity', methods: ['POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/config-changes', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/confirmation/confirm', methods: ['POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/confirmation/request', methods: ['POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/data-inventory', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/events', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/evidence', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/retention', methods: ['GET', 'POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/role-changes', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/suspicious-activity', methods: ['GET'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/security/vulnerability-scan', methods: ['POST'], wrappers: ['withPermissionAndMfa'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/support/tickets', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Platform admin surface' },
  { path: '/api/admin/users/[id]', methods: ['GET', 'PATCH'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Role changes additionally permission-checked inside handler' },
  { path: '/api/admin/users', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Safe-column projection only (no credential fields)' },

  // ─── Domain: agents (10 routes) ──────────────────────────────────
  { path: '/api/agents/[id]/approvals', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/[id]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/[id]/run', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/[id]/runs/[runId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/[id]/runs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/activity', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents/approvals/[id]/decide', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/agents/approvals', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/agents', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/agents/system', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: ai (15 routes) ──────────────────────────────────────
  { path: '/api/ai/analysis/[leadId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/ai/analyze', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/chat/cancel', methods: ['DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/chat', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/chat/stream', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/costs', methods: ['GET'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/outreach/generate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/prompts', methods: ['GET', 'POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/rag/context', methods: ['GET', 'POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/rag/ingest-csv', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/rag/ingest-url', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/rag/ingest', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/score', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/usage', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/ai/vector-search', methods: ['POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: analytics (20 routes) ───────────────────────────────
  { path: '/api/analytics/ai', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/anomalies/[id]', methods: ['PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/anomalies', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/benchmarks', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/analytics/billing', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/formulas/[id]', methods: ['GET', 'POST', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/formulas', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/insights/[id]', methods: ['PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/insights', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/leads', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/metrics/catalog', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/metrics/export', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/analytics/metrics/reconciliation', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/analytics/metrics', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/analytics/predictions/[id]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/predictions', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/share/[token]', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/share', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/analytics/workflows', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: audit (2 routes) ───────────────────────────────────
  { path: '/api/audit/export', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/audit', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },

  // ─── Domain: auth (33 routes) ────────────────────────────────────
  { path: '/api/auth/activity', methods: ['GET', 'POST'], wrappers: ['verifyToken'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/callback/google', methods: ['GET', 'POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'OAuth callback; state-validated' },
  { path: '/api/auth/config', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Public auth configuration descriptor' },
  { path: '/api/auth/debug', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/auth/diagnostic', methods: ['GET'], wrappers: ['devOnly'] as RouteAuthWrapper[], scope: 'dev-gated', status: 'PUBLIC_BY_DESIGN', notes: 'Dev-gated read-only env fingerprint diagnostics (never full secrets)' },
  { path: '/api/auth/email-diagnostic', methods: ['GET'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/auth/forgot-password', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Password reset request; rate-limited; never reveals account existence' },
  { path: '/api/auth/google/callback', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Google OAuth callback; state-validated' },
  { path: '/api/auth/google/redirect-uri', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Reports configured redirect URI' },
  { path: '/api/auth/google/relay', methods: ['GET'], wrappers: ['devOnly'] as RouteAuthWrapper[], scope: 'dev-gated', status: 'PUBLIC_BY_DESIGN', notes: 'Verifies short-lived signed relay JWT' },
  { path: '/api/auth/google', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Initiates Google OAuth; signs state' },
  { path: '/api/auth/google/state', methods: ['GET'], wrappers: ['devOnly'] as RouteAuthWrapper[], scope: 'dev-gated', status: 'PUBLIC_BY_DESIGN', notes: 'Dev-gated OAuth state signer' },
  { path: '/api/auth/magic-link/request', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Magic-link request; rate-limited' },
  { path: '/api/auth/magic-link/verify', methods: ['GET', 'POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Token-verified magic link consumption' },
  { path: '/api/auth/me', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/auth/mfa/confirm', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/mfa/disable', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/mfa/setup', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/mfa/verify', methods: ['POST'], wrappers: ['verifyToken'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/auth/otp/request', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'OTP request; rate-limited' },
  { path: '/api/auth/otp/verify', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'OTP verification' },
  { path: '/api/auth/refresh', methods: ['POST'], wrappers: ['verifyToken'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/auth/resend-verification', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Email re-verification request' },
  { path: '/api/auth/reset-password', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Reset token-verified password set' },
  { path: '/api/auth/security/alerts', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/security/devices', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/security/lock-status', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/session-status', methods: ['GET'], wrappers: ['verifyToken'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/set-password', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Post-signup/invite password set' },
  { path: '/api/auth/signin', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/auth/signout', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/auth/signup', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Registration' },
  { path: '/api/auth/verify-email', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Verification token consumption' },

  // ─── Domain: autonomous-outreach (2 routes) ─────────────────────
  { path: '/api/autonomous-outreach/dispatch', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous-outreach/generate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: autonomous (8 routes) ──────────────────────────────
  { path: '/api/autonomous/campaign/[campaignId]', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/campaign/list', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/campaign/parse', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/campaign', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/classify-reply', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/pipeline/move', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/research', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autonomous/send-outreach', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: autopilot (10 routes) ───────────────────────────────
  { path: '/api/autopilot/[id]/cancel-run', methods: ['POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/[id]/resume-run', methods: ['POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/[id]/retry-run', methods: ['POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/[id]/run', methods: ['POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/[id]/runs/[runId]/activity', methods: ['GET'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/countries', methods: ['GET'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot/niches', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/autopilot', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/autopilot/workflows', methods: ['GET'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: billing (6 routes) ─────────────────────────────────
  { path: '/api/billing/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/billing/history', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/billing/invoices/[invoiceId]/download', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/billing/plan-comparison', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/billing/plan-transitions', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/billing/recovery', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: business-profiles (5 routes) ───────────────────────
  { path: '/api/business-profiles/[id]/research', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-profiles/[id]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-profiles/[id]/web-properties/[webPropertyId]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-profiles/[id]/web-properties', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-profiles', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: business-units (7 routes) ──────────────────────────
  { path: '/api/business-units/[id]/members', methods: ['GET', 'POST', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/business-units/[id]/rollup', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-units/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/business-units/reports/[reportId]/compute', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-units/reports/[reportId]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-units/reports', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/business-units', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: calendar (13 routes) ────────────────────────────────
  { path: '/api/calendar/[eventId]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/ai-book', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/availability', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/callback', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Google Calendar OAuth callback; HMAC state embeds user' },
  { path: '/api/calendar/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/disconnect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/events/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/events', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/intelligence', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/reminders', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/watch', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/watch/stop', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/calendar/webhook', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Google channel notification; x-goog-channel-token verified' },

  // ─── Domain: campaigns (9 routes) ───────────────────────────────
  { path: '/api/campaigns/[id]/advance', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/[id]/enroll', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/[id]/memberships/[membershipId]/approve', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/[id]/memberships', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/[id]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/[id]/steps', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/suppression/[entryId]', methods: ['DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/campaigns/suppression', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: chat-sessions (1 routes) ───────────────────────────
  { path: '/api/chat-sessions', methods: ['GET', 'POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: company-research (1 routes) ────────────────────────
  { path: '/api/company-research', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: competitor (2 routes) ──────────────────────────────
  { path: '/api/competitor/[id]', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitor', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: competitors (13 routes) ─────────────────────────────
  { path: '/api/competitors/[id]/compare', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/insights', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/opportunities', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/pricing', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/reviews', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/seo', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/snapshots', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/social', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/[id]/website', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/analyze', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors/discover', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/competitors', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: connected-accounts (5 routes) ──────────────────────
  { path: '/api/connected-accounts/[id]/disconnect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/connected-accounts/[id]/validate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/connected-accounts/catalog', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Static integration catalog; no PII' },
  { path: '/api/connected-accounts/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/connected-accounts', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: credits (6 routes) ─────────────────────────────────
  { path: '/api/credits/autopilot-estimate', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/credits/consumption', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/credits/explain', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/credits/history', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/credits/provider-spend', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/credits', methods: ['GET', 'POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: crm (18 routes) ─────────────────────────────────────
  { path: '/api/crm/companies/[id]/leads', methods: ['POST', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/companies/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/companies', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/custom-fields/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/custom-fields', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/custom-fields/values', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/history/lead/[leadId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/history/pipeline', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/leads/bulk', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/leads/dedupe', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/leads/export', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/leads/import', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/leads/merge', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/saved-views/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/crm/saved-views', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/stages/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/stages/assign', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/crm/stages', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: cron (14 routes) ────────────────────────────────────
  { path: '/api/cron/autonomous-outreach', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/autopilot-scheduler', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/credit-renewal', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/end-of-period', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/expire-api-keys', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/hot-lead-scan', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/meeting-reminders', methods: ['GET', 'POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK', notes: 'POST delegates to GET (cron-secret verified)' },
  { path: '/api/cron/payment-reconciliation', methods: ['GET'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/process-gmail-replies', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/process-sequences', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/renew-subscriptions', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/sdr-cycle', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/sequence-processing', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/cron/workflow-scheduler', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },

  // ─── Domain: custom-objects (15 routes) ──────────────────────────
  { path: '/api/custom-objects/[id]/fields/[fieldId]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/fields', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/links/[linkId]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/links/[linkId]/values', methods: ['GET', 'POST', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/links', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/records/[recordId]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/records', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/segments/[segmentId]/preview', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/segments/[segmentId]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/segments', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/custom-objects/[id]/workflow-rules/[ruleId]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/workflow-rules', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects/[id]/workflow-rules/runs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/custom-objects', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: dashboard (50 routes) ───────────────────────────────
  { path: '/api/dashboard/account-growth', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/activities', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/ai-copilot', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/audit-logs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/automation-rules', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/budget', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/campaigns', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/churn-risk', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/client-onboarding', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/competitors', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/compliance-security', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/contacts', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/credit-usage', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/custom-alerts', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/data-quality', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/deal-pipeline', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/deal-risk', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/deals-performance', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/document-collaboration', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/email-performance', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/email-templates', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/engagement-scores', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/executive-summary', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/exports', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/funnel-velocity', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/goals', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/integration-health', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/lead-activities', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/lead-scoring', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/lead-sources', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/market-analysis', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/meetings', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/messaging', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/dashboard/notifications', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/performance-benchmark', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/pipeline-forecast', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/pipeline-health', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/revenue-forecast', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/revenue-waterfall', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/sales-playbook', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/search', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/settings', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/dashboard/tasks', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/team-leaderboard', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/dashboard/team-workload', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/dashboard/telegram', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/territory-map', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/weekly-digest', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/whatsapp', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/dashboard/workflow-analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: deals (2 routes) ───────────────────────────────────
  { path: '/api/deals/[id]', methods: ['PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/deals', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: discovery (5 routes) ───────────────────────────────
  { path: '/api/discovery/leads', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/discovery/parse-intent', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/discovery/sources', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/discovery/start', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/discovery/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: email-verification (3 routes) ──────────────────────
  { path: '/api/email-verification/bulk/[jobId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email-verification/bulk', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email-verification/verify', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: email (12 routes) ───────────────────────────────────
  { path: '/api/email/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email/bounces', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email/deliverability/campaign-health', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email/deliverability/domains', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email/deliverability/warmup/[mailboxId]/exchanges', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email/deliverability/warmup/[mailboxId]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email/deliverability/warmup/[mailboxId]/transitions', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email/deliverability/warmup/providers', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email/deliverability/warmup', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/email/schedule', methods: ['GET', 'POST', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/email/tracking/click/[id]', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Click-tracking redirect; id is server-stored URL' },
  { path: '/api/email/tracking/open/[id]', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: '1x1 tracking pixel' },

  // ─── Domain: entitlements (3 routes) ────────────────────────────
  { path: '/api/entitlements/check-credits', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/entitlements/quota', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/entitlements', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: events (6 routes) ──────────────────────────────────
  { path: '/api/events/ai', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/events/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/events/messages', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/events/notifications', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/events/payments', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/events/workflows', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: export (2 routes) ──────────────────────────────────
  { path: '/api/export/preview', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'withAuth; preview data' },
  { path: '/api/export', methods: ['GET'], wrappers: ['withFeature', 'withCredits'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'withFeature(data_export) + withCredits(5) + rate limit; queries userId-scoped' },

  // ─── Domain: feedback (5 routes) ────────────────────────────────
  { path: '/api/feedback/[id]/comment', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/feedback/[id]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/feedback/crash', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Crash reporter; IP rate-limited 50/hr; needed pre-auth' },
  { path: '/api/feedback/retry-emails', methods: ['GET', 'POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'CRON_SECRET bearer OR withSuperAdmin; GET delegates to POST' },
  { path: '/api/feedback', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: gap-analysis (3 routes) ────────────────────────────
  { path: '/api/gap-analysis/remediation', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gap-analysis', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gap-analysis/score', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: gdpr (6 routes) ────────────────────────────────────
  { path: '/api/gdpr/consent', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gdpr/delete', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gdpr/dpa', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gdpr/export', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/gdpr/policies', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gdpr/retention', methods: ['GET', 'POST'], wrappers: ['withAuth', 'withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },

  // ─── Domain: gmail (22 routes) ───────────────────────────────────
  { path: '/api/gmail/accounts', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/callback', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Gmail OAuth callback; state-validated' },
  { path: '/api/gmail/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/disconnect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/draft', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/inbox', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/jobs/process', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/outreach-to-draft', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/process-replies', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/process-replies/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/pubsub/setup', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/pubsub/webhook', methods: ['GET', 'POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'PubSub push; token-verified' },
  { path: '/api/gmail/reply-intelligence', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/reply', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/send', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/gmail/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/sync', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/thread/[id]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/threads', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/gmail/tracking/click', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Click tracking redirect. FINDING W1A-F1: open redirect via attacker-supplied base64url ?url= even on invalid tracking id (see inventory doc §Findings)' },
  { path: '/api/gmail/tracking/pixel/[messageId]', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Tracking pixel' },
  { path: '/api/gmail/unsubscribe', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Token-verified one-click unsubscribe' },

  // ─── Domain: health (6 routes) ──────────────────────────────────
  { path: '/api/health/database', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'DB health (no data rows)' },
  { path: '/api/health/detailed', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/health/live', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Liveness' },
  { path: '/api/health/ready', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Readiness' },
  { path: '/api/health', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Liveness descriptor' },
  { path: '/api/health/synthetic', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },

  // ─── Domain: hot-leads (2 routes) ───────────────────────────────
  { path: '/api/hot-leads/detect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/hot-leads/feed', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: insights (1 routes) ────────────────────────────────
  { path: '/api/insights', methods: ['GET'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: integrations (25 routes) ────────────────────────────
  { path: '/api/integrations/ai-providers/executions', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/ai-providers/models', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/ai-providers', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/ai-providers/validate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/apollo/validate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/conflicts/[id]/resolve', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/connections/[id]/conflicts', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/connections/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/connections/[id]/sync', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/connections/[id]/test', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/connections', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/integrations/connectors', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/gmail/connect', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/gmail/revoke', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/gmail', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/google/callback', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Google OAuth callback; HMAC state embeds userId' },
  { path: '/api/integrations/google/connect', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/google/disconnect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/hunter/domain-search', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/integrations/telegram/disconnect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/telegram/generate-code', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/telegram', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/whatsapp', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/whatsapp/send-otp', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/integrations/whatsapp/verify-otp', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: lead-discovery (1 routes) ──────────────────────────
  { path: '/api/lead-discovery', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'GET returns provider configuration flags only; POST withAuth' },

  // ─── Domain: leads (32 routes) ───────────────────────────────────
  { path: '/api/leads/[id]/activities', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/analyze-website', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]/analyze', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]/communications', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/deals', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/enrich', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]/explain-scores', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]/move-stage', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/notes', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/outreach', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]/reminders', methods: ['GET', 'POST', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/[id]/research', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/[id]', methods: ['GET', 'PUT', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK', notes: 'PATCH delegates to withAuth-wrapped PUT' },
  { path: '/api/leads/ai-scores', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/compare', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/discover', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/discover/status/[jobId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/discover/suggestions', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/export', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/gap-analysis', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/hot-leads', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/hot', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/hot/scan', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/hot/stats', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/import', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/merge', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/proxy-pool', methods: ['GET', 'POST', 'DELETE'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/leads/reply-intelligence', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/scraping-metrics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/leads/search', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/leads/stats', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: mcp (1 routes) ─────────────────────────────────────
  { path: '/api/mcp', methods: ['GET', 'POST'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK', notes: 'POST withApiKey (JSON-RPC, read-only scope); GET unsupported' },

  // ─── Domain: meetings (27 routes) ────────────────────────────────
  { path: '/api/meetings/[id]/action-items', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/agenda', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/approve', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/complete', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/extract-actions', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/follow-up-email', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/follow-up', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/intelligence/extract', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/intelligence/follow-ups', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/intelligence/pipeline-update', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/intelligence', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/meetings/[id]/objections', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/prep', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/reschedule', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/sentiment', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/[id]/status', methods: ['PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/approve', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/check-availability', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/detect-intent', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/pending-approvals', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/reminders/process', methods: ['POST'], wrappers: ['cronSecret'] as RouteAuthWrapper[], scope: 'cron', status: 'OK' },
  { path: '/api/meetings/reminders', methods: ['GET', 'POST', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/settings', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/stats', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/meetings/suggest-slots', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: messages (2 routes) ────────────────────────────────
  { path: '/api/messages/[id]', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/messages', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: messaging (6 routes) ───────────────────────────────
  { path: '/api/messaging/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/messaging/broadcasts/[id]', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/messaging/broadcasts', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/messaging/media/[id]', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/messaging/templates/[id]', methods: ['GET', 'POST', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/messaging/templates', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: metrics (3 routes) ─────────────────────────────────
  { path: '/api/metrics/dashboard', methods: ['GET'], wrappers: ['withAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'withAdmin with role-scoped payload: tenant admins get account-scoped data only' },
  { path: '/api/metrics', methods: ['GET'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/metrics/scrape', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'ops-token', status: 'PUBLIC_BY_DESIGN', notes: 'Prometheus scrape; METRICS_SCRAPE_TOKEN bearer (fail-closed in prod); low-cardinality labels only' },

  // ─── Domain: notifications (8 routes) ───────────────────────────
  { path: '/api/notifications/[id]/read', methods: ['PATCH'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications/archive', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications/mark-read', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications/push/subscribe', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications/push/vapid-keys', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Public VAPID key material only' },
  { path: '/api/notifications/read', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/notifications', methods: ['GET', 'PATCH'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: onboarding (4 routes) ──────────────────────────────
  { path: '/api/onboarding/adoption', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/onboarding/education', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/onboarding/feedback', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/onboarding/guide', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: ops (1 routes) ─────────────────────────────────────
  { path: '/api/ops/alerts/webhook', methods: ['GET', 'POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Alertmanager webhook; Bearer OPS_ALERT_WEBHOOK_TOKEN constant-time compare' },

  // ─── Domain: outreach (8 routes) ────────────────────────────────
  { path: '/api/outreach/autonomous', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/autonomy-status', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/batch', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/enroll', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/execute', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/messages', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/outreach/send', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: payments (31 routes) ────────────────────────────────
  { path: '/api/payments/cancel', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/config-status', methods: ['GET'], wrappers: ['withAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'withAdmin (tenant owner/admin may read provider config status)' },
  { path: '/api/payments/confirm-payment', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/confirm', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/create-checkout-session', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/create-order', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/create-stripe-session', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/credit-addons', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'GET returns public static catalog; POST withAuth' },
  { path: '/api/payments/history', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoice/[id]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoices/[id]/download', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoices/[id]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoices/generate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoices/resend-email', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/invoices', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/preview', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/process-billing', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/provider-status', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Static provider availability' },
  { path: '/api/payments/razorpay/verify', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/refund', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/payments/retry', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/sse', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/stripe-portal', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/stripe-success', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Post-checkout return URL (session bound)' },
  { path: '/api/payments/validate-coupon', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/verify-session', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'GET/POST delegate to withAuth-wrapped handler' },
  { path: '/api/payments/verify', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/webhook-replay', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/payments/webhook/razorpay', methods: ['POST'], wrappers: ['webhookSecret'] as RouteAuthWrapper[], scope: 'webhook', status: 'OK' },
  { path: '/api/payments/webhook/stripe', methods: ['POST'], wrappers: ['webhookSecret'] as RouteAuthWrapper[], scope: 'webhook', status: 'OK' },

  // ─── Domain: pipeline (1 routes) ────────────────────────────────
  { path: '/api/pipeline', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: prospecting (6 routes) ─────────────────────────────
  { path: '/api/prospecting/offer-profile', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/prospecting/pipeline/run', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/prospecting/pipeline/send-email', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/prospecting/pipeline/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/prospecting/research-batch', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/prospecting/research-batch/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: realtime (2 routes) ────────────────────────────────
  { path: '/api/realtime/recover', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/realtime/status', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Aggregated connection counters only' },

  // ─── Domain: reminders (1 routes) ───────────────────────────────
  { path: '/api/reminders', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: reply-handler (1 routes) ───────────────────────────
  { path: '/api/reply-handler', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: reply-intel (1 routes) ─────────────────────────────
  { path: '/api/reply-intel/process', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: reply-intelligence (4 routes) ──────────────────────
  { path: '/api/reply-intelligence/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/reply-intelligence/analyze', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/reply-intelligence/buying-signals', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/reply-intelligence/classify', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: reports (6 routes) ─────────────────────────────────
  { path: '/api/reports/[id]/execute', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'Service enforces report.userId === user.id' },
  { path: '/api/reports/[id]/export', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'Service enforces report.userId === user.id (isPublic defaults false and is not API-settable)' },
  { path: '/api/reports/[id]', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'Ownership verified; delete uses conditional predicate' },
  { path: '/api/reports/[id]/schedule', methods: ['POST', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'Service enforces owner-only schedule mutations' },
  { path: '/api/reports', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK', notes: 'List/create userId-scoped; orgId recorded on create' },
  { path: '/api/reports/templates', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: root (1 routes) ────────────────────────────────────
  { path: '/api', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Service descriptor; endpoint list only' },

  // ─── Domain: sales-assistant (1 routes) ─────────────────────────
  { path: '/api/sales-assistant', methods: ['POST'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: sdr (1 routes) ─────────────────────────────────────
  { path: '/api/sdr', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: sentry (1 routes) ──────────────────────────────────
  { path: '/api/sentry', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Sentry envelope tunnel; DSN host validated' },

  // ─── Domain: sequences (13 routes) ───────────────────────────────
  { path: '/api/sequences/[id]/enroll', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/[id]/pause', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/[id]/resume', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/[id]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/create', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/enroll', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/enrollments/[id]', methods: ['GET', 'POST', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/list', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/pause', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences/process', methods: ['POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK' },
  { path: '/api/sequences/resume', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/sequences', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: settings (50 routes) ────────────────────────────────
  { path: '/api/settings/2fa/disable', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/2fa/setup', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/2fa/status', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/2fa/verify', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/account/delete-request', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/account/export-download', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'Token hash + ownership + expiry + constant-time compare' },
  { path: '/api/settings/account/export-request', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys/[id]/revoke', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys/[id]/rotate', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys/analytics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys/docs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/api-keys', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/appearance', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/audit-log', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/autonomy-mode', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/avatar', methods: ['POST', 'DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/checklist', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/clear-data', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/delete-account', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/developer-access', methods: ['GET', 'PATCH'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/export', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/integrations', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/integrations/telegram/link', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/integrations/whatsapp/confirm', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/integrations/whatsapp/verify', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/login-history', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/meeting-provider', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/notifications', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/onboarding', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/org/branding', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/org/create', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/org/invites/[id]', methods: ['GET', 'POST', 'DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/org/invites', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/org', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/org/white-label', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/password/request-otp', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/password', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/personal-context', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/profile', methods: ['GET', 'PUT'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/provider-budgets', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/provider-credentials/[provider]', methods: ['DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/provider-credentials/[provider]/test', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/provider-credentials', methods: ['GET', 'PUT'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/sessions/[id]', methods: ['DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/sessions/revoke-all', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/sessions', methods: ['GET'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/settings/team/accept', methods: ['POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/team/invite/[id]', methods: ['DELETE'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/settings/team/invite', methods: ['GET', 'POST'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: social (8 routes) ──────────────────────────────────
  { path: '/api/social/connections/[connectionId]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/connections', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/drafts/[id]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/social/drafts', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/external-actions/[actionId]/approve', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/external-actions/[actionId]/execute', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/external-actions/[actionId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/social/external-actions', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: subscriptions (8 routes) ───────────────────────────
  { path: '/api/subscriptions/cancel', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/check-eligibility', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/current', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/downgrade-preview', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/entitlements', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/trial', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/upgrade-preview', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/subscriptions/usage', methods: ['GET'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: support (7 routes) ─────────────────────────────────
  { path: '/api/support/diagnostics', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/support/kb/articles/[slug]/feedback', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/support/kb/articles/[slug]', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Public knowledge base article' },
  { path: '/api/support/kb/articles', methods: ['GET'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Public knowledge base' },
  { path: '/api/support/tickets/[id]/messages', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/support/tickets/[id]', methods: ['GET', 'PATCH'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/support/tickets', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: team (5 routes) ────────────────────────────────────
  { path: '/api/team/[id]', methods: ['PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/team/invite/[token]', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK', notes: 'GET is token-capability preview (org name only); POST accept is withAuth' },
  { path: '/api/team/invite/revoke/[id]', methods: ['DELETE'], wrappers: ['withPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/team', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },
  { path: '/api/team/transfer-ownership', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: telegram (4 routes) ────────────────────────────────
  { path: '/api/telegram/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/telegram/send', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/telegram/status', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/telegram/webhook', methods: ['POST'], wrappers: ['webhookSecret'] as RouteAuthWrapper[], scope: 'webhook', status: 'OK', notes: 'x-telegram-bot-api-secret-token verified' },

  // ─── Domain: templates (1 routes) ───────────────────────────────
  { path: '/api/templates', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: v1/deals (2 routes) ────────────────────────────────
  { path: '/api/v1/deals/[id]', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },
  { path: '/api/v1/deals', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },

  // ─── Domain: v1/leads (3 routes) ────────────────────────────────
  { path: '/api/v1/leads/[id]/activities', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },
  { path: '/api/v1/leads/[id]', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },
  { path: '/api/v1/leads', methods: ['GET', 'POST'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },

  // ─── Domain: v1/meetings (2 routes) ─────────────────────────────
  { path: '/api/v1/meetings/[id]', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },
  { path: '/api/v1/meetings', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },

  // ─── Domain: v1/workspace (1 routes) ────────────────────────────
  { path: '/api/v1/workspace', methods: ['GET'], wrappers: ['withApiKey'] as RouteAuthWrapper[], scope: 'api-key-tenant', status: 'OK' },

  // ─── Domain: webhooks (4 routes) ────────────────────────────────
  { path: '/api/webhooks/endpoints/[id]/replay', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/webhooks/endpoints/[id]/rotate-secret', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/webhooks/endpoints/[id]', methods: ['GET', 'PATCH', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/webhooks/endpoints', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'workspace', status: 'OK' },

  // ─── Domain: website-score (1 routes) ───────────────────────────
  { path: '/api/website-score', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },

  // ─── Domain: whatsapp (6 routes) ────────────────────────────────
  { path: '/api/whatsapp/meta/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/whatsapp/meta/send', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/whatsapp/meta/webhook', methods: ['GET', 'POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Meta webhook; X-Hub-Signature-256 verified' },
  { path: '/api/whatsapp/twilio/connect', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/whatsapp/twilio/send', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/whatsapp/twilio/webhook', methods: ['POST'], wrappers: ['public'] as RouteAuthWrapper[], scope: 'public', status: 'PUBLIC_BY_DESIGN', notes: 'Twilio webhook; signature/token verified' },

  // ─── Domain: workflows (26 routes) ───────────────────────────────
  { path: '/api/workflows/[id]/cancel', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/[id]/duplicate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/[id]/execute', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/[id]/pause', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/[id]/resume', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/[id]', methods: ['GET', 'PUT', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/ai-generate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/dead-letter/[executionId]', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/dead-letter', methods: ['GET', 'DELETE'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/cancel', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/logs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/pause', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/replay', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/resume', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]/retry', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions/[executionId]', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/executions', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/logs', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/metrics', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/metrics/timeline', methods: ['GET'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows', methods: ['GET', 'POST'], wrappers: ['withDualAuthPermission'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/templates', methods: ['GET', 'POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/trigger', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/validate', methods: ['POST'], wrappers: ['withAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK' },
  { path: '/api/workflows/webhook/[...path]', methods: ['POST'], wrappers: ['webhookSecret'] as RouteAuthWrapper[], scope: 'webhook', status: 'OK' },
  { path: '/api/workflows/webhook/[id]', methods: ['POST'], wrappers: ['webhookSecret'] as RouteAuthWrapper[], scope: 'webhook', status: 'OK' },

  // ─── Domain: workspace (1 routes) ───────────────────────────────
  { path: '/api/workspace/download-source', methods: ['GET', 'POST'], wrappers: ['withSuperAdmin'] as RouteAuthWrapper[], scope: 'admin-platform', status: 'OK', notes: 'Streams git archive of tracked files; super_admin + MFA; refuses if .env tracked' },

  // ─── Domain: ws (1 routes) ──────────────────────────────────────
  { path: '/api/ws', methods: ['GET', 'OPTIONS'], wrappers: ['requireAuth'] as RouteAuthWrapper[], scope: 'user', status: 'OK', notes: 'requireAuth + origin check; OPTIONS is CORS preflight' },

];

/** Count of routes per status. */
export const ROUTE_INVENTORY_STATUS_COUNTS: Record<RouteAuthzStatus, number> = {
  OK: ROUTE_INVENTORY.filter((r) => r.status === 'OK').length,
  PUBLIC_BY_DESIGN: ROUTE_INVENTORY.filter((r) => r.status === 'PUBLIC_BY_DESIGN').length,
  MISSING_AUTHZ: ROUTE_INVENTORY.filter((r) => r.status === 'MISSING_AUTHZ').length,
  MISSING_WORKSPACE_SCOPE: ROUTE_INVENTORY.filter((r) => r.status === 'MISSING_WORKSPACE_SCOPE').length,
};

/** All routes with a given status. */
export function routesByStatus(status: RouteAuthzStatus): RouteInventoryEntry[] {
  return ROUTE_INVENTORY.filter((r) => r.status === status);
}

/** All routes within a top-level API domain (e.g. 'admin', 'reports'). */
export function routesByDomain(domain: string): RouteInventoryEntry[] {
  return ROUTE_INVENTORY.filter((r) => {
    const parts = r.path.replace(/^\//, '').split('/');
    if (parts[0] !== 'api') return false;
    const d = parts[1] === 'v1' ? `v1/${parts[2]}` : parts[1];
    return d === domain || parts[1] === domain;
  });
}

/** Total number of inventoried routes. */
export const ROUTE_INVENTORY_SIZE: number = ROUTE_INVENTORY.length;

