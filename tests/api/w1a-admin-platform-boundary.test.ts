// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — W1-A: Admin Platform Boundary Tests
// (Mandate §4.1 — resource/API classification, admin domain)
//
// Locks in the verified authorization behavior of the platform admin
// surface that is NOT already covered by:
//   - tests/api/admin-security-routes.test.ts (withPermissionAndMfa family)
//   - tests/unit/admin-billing-routes.test.ts
//   - tests/unit/admin-operations-routes.test.ts
//
// Covered here (withSuperAdmin family — real auth-middleware, mocked db):
//   GET /api/admin/overview
//     - unauthenticated            → 401
//     - tenant owner               → 403 (super admin required)
//     - super_admin WITHOUT MFA    → 403 MFA_REQUIRED (fail-closed)
//     - super_admin WITH MFA       → 200 (aggregates computed)
//   GET /api/admin/users
//     - unauthenticated            → 401
//     - tenant admin               → 403
//     - super_admin WITHOUT MFA    → 403 MFA_REQUIRED
//     - super_admin WITH MFA       → 200 (safe projection only)
//
// These are characterization tests: the W1-A inventory
// (docs/product/RESOURCE-AUTHORIZATION-INVENTORY.md) found ZERO
// MISSING_AUTHZ gaps in admin/** on mega-swarm @ b2dbb154 — these tests
// protect that state against regressions.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Mock @/lib/auth (real auth-middleware runs on top of it) ───────
const mockGetAuthUser = vi.fn();
vi.mock('@/lib/auth', () => ({
  getAuthUser: (...args: unknown[]) => mockGetAuthUser(...args),
  AuthError: class AuthError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number = 401) {
      super(message);
      this.name = 'AuthError';
      this.statusCode = statusCode;
    }
  },
}));

// ─── Mock @/lib/db ─────────────────────────────────────────────────
const dbMocks = vi.hoisted(() => {
  const groupBy = vi.fn().mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(0);
  const findMany = vi.fn().mockResolvedValue([]);
  const aggregate = vi.fn().mockResolvedValue({ _sum: { amount: 0, credits: 0 } });
  return {
    user: { count, findMany, groupBy, aggregate },
    lead: { count },
    workflowDefinition: { count },
    workflowExecution: { count, groupBy },
    outreachSequence: { count },
    outreachMessage: { count, groupBy },
    autopilotWorkflow: { count },
    autopilotRun: { count, groupBy },
    modelInvocation: { count },
    aiCostRecord: { count },
    subscription: { count },
    paymentOrder: { findMany, count, aggregate },
    creditsLedger: { count },
    feedbackReport: { count, groupBy },
    systemEvent: { count },
    auditLog: { findMany: vi.fn().mockResolvedValue([]) },
  };
});
vi.mock('@/lib/db', () => ({ db: dbMocks }));

// ─── Mock transitive deps of auth-middleware ───────────────────────
vi.mock('@/lib/api-key-middleware', () => ({
  withDualAuth: vi.fn().mockResolvedValue({
    authenticated: false,
    error: Response.json({ error: 'Authentication required' }, { status: 401 }),
  }),
}));
vi.mock('@/lib/api-key-service', () => ({
  recordApiKeyUsage: vi.fn().mockResolvedValue(undefined),
}));

// ─── Import route handlers AFTER mocks are in place ────────────────
import * as adminOverviewRoute from '@/app/api/admin/overview/route';
import * as adminUsersRoute from '@/app/api/admin/users/route';

const SUPER_ADMIN_MFA = {
  id: 'sa-1',
  email: 'admin@example.com',
  name: 'Platform Admin',
  role: 'super_admin',
  plan: 'elite',
  orgId: null,
  emailVerified: true,
  mfaEnabled: true,
  avatarUrl: null,
};
const SUPER_ADMIN_NO_MFA = { ...SUPER_ADMIN_MFA, id: 'sa-2', mfaEnabled: false };
const TENANT_OWNER = {
  ...SUPER_ADMIN_MFA,
  id: 'owner-1',
  role: 'owner',
  orgId: 'org-1',
};
const TENANT_ADMIN = {
  ...SUPER_ADMIN_MFA,
  id: 'admin-1',
  role: 'admin',
  orgId: 'org-1',
};

function makeRequest(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, { method: 'GET' });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default safe values for the 200-path aggregates
  dbMocks.user.count.mockResolvedValue(0);
  dbMocks.user.groupBy.mockResolvedValue([]);
  dbMocks.user.findMany.mockResolvedValue([]);
  dbMocks.user.aggregate.mockResolvedValue({ _sum: { credits: 0 } });
  dbMocks.paymentOrder.findMany.mockResolvedValue([]);
  dbMocks.paymentOrder.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
  dbMocks.workflowExecution.groupBy.mockResolvedValue([]);
  dbMocks.outreachMessage.groupBy.mockResolvedValue([]);
  dbMocks.autopilotRun.groupBy.mockResolvedValue([]);
});

describe('GET /api/admin/overview — platform boundary (withSuperAdmin)', () => {
  it('unauthenticated → 401', async () => {
    mockGetAuthUser.mockResolvedValue(null);
    const res = await adminOverviewRoute.GET(makeRequest('/api/admin/overview'));
    expect(res.status).toBe(401);
  });

  it('tenant owner → 403 (org roles must never reach platform-wide data)', async () => {
    mockGetAuthUser.mockResolvedValue(TENANT_OWNER);
    const res = await adminOverviewRoute.GET(makeRequest('/api/admin/overview'));
    expect(res.status).toBe(403);
    // No platform aggregate query may run for a rejected caller
    expect(dbMocks.user.count).not.toHaveBeenCalled();
  });

  it('super_admin WITHOUT MFA → 403 MFA_REQUIRED (fail-closed)', async () => {
    mockGetAuthUser.mockResolvedValue(SUPER_ADMIN_NO_MFA);
    const res = await adminOverviewRoute.GET(makeRequest('/api/admin/overview'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('MFA_REQUIRED');
    expect(dbMocks.user.count).not.toHaveBeenCalled();
  });

  it('super_admin WITH MFA → 200 and computes platform aggregates', async () => {
    dbMocks.user.count.mockResolvedValue(7);
    dbMocks.user.findMany.mockResolvedValue([
      { id: 'u1', email: 'a@x.com', name: 'A', role: 'member', plan: 'free', isActive: true, createdAt: new Date() },
    ]);
    mockGetAuthUser.mockResolvedValue(SUPER_ADMIN_MFA);
    const res = await adminOverviewRoute.GET(makeRequest('/api/admin/overview'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.users.total).toBe(7);
    // Platform-wide (cross-tenant) user counts were issued
    expect(dbMocks.user.count).toHaveBeenCalled();
  });
});

describe('GET /api/admin/users — platform boundary (withSuperAdmin)', () => {
  it('unauthenticated → 401', async () => {
    mockGetAuthUser.mockResolvedValue(null);
    const res = await adminUsersRoute.GET(makeRequest('/api/admin/users'));
    expect(res.status).toBe(401);
  });

  it('tenant admin → 403 (tenant roles cannot enumerate all platform users)', async () => {
    mockGetAuthUser.mockResolvedValue(TENANT_ADMIN);
    const res = await adminUsersRoute.GET(makeRequest('/api/admin/users'));
    expect(res.status).toBe(403);
    expect(dbMocks.user.findMany).not.toHaveBeenCalled();
  });

  it('super_admin WITHOUT MFA → 403 MFA_REQUIRED (fail-closed)', async () => {
    mockGetAuthUser.mockResolvedValue(SUPER_ADMIN_NO_MFA);
    const res = await adminUsersRoute.GET(makeRequest('/api/admin/users'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('MFA_REQUIRED');
  });

  it('super_admin WITH MFA → 200, lists only non-deleted users via safe projection', async () => {
    dbMocks.user.findMany.mockResolvedValue([
      { id: 'u1', email: 'u1@x.com', name: 'U1', role: 'member', plan: 'free' },
    ]);
    dbMocks.user.count.mockResolvedValue(1);
    mockGetAuthUser.mockResolvedValue(SUPER_ADMIN_MFA);
    const res = await adminUsersRoute.GET(makeRequest('/api/admin/users'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.users).toHaveLength(1);
    // The listing predicate must exclude soft-deleted accounts
    expect(dbMocks.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      })
    );
    // Projection must never select credential fields
    const selectArg = dbMocks.user.findMany.mock.calls[0][0].select as Record<string, unknown>;
    expect(selectArg).not.toHaveProperty('passwordHash');
    expect(selectArg).not.toHaveProperty('loginOtp');
    expect(selectArg).not.toHaveProperty('magicLinkToken');
  });
});
