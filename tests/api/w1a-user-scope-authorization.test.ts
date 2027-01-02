// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — W1-A: User-Scope Authorization Tests
// (Mandate §4.1 — resource/API classification: reports, integrations,
//  export domains)
//
// Locks in the verified authorization behavior of:
//   GET  /api/reports            → list strictly userId-scoped
//   GET  /api/reports/[id]       → ownership verified before read
//   GET  /api/integrations/connections/[id]
//                                  → connection loaded through the
//                                    userId-scoped service predicate;
//                                    foreign ids fail closed (404)
//   GET  /api/export             → withFeature(data_export) plan gate +
//                                  withCredits(5) credit gate + rate
//                                  limit + userId-scoped queries
//
// These are characterization tests: the W1-A inventory
// (docs/product/RESOURCE-AUTHORIZATION-INVENTORY.md) found ZERO
// MISSING_AUTHZ / MISSING_WORKSPACE_SCOPE gaps in these domains on
// mega-swarm @ b2dbb154 — these tests protect that state.
//
// Style follows tests/unit/report-delete-tenant-isolation.test.ts
// (mocked withAuth invokes the handler directly) and
// tests/api/admin-security-routes.test.ts (transitive dep mocks).
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ─── Shared hoisted state ──────────────────────────────────────────
const state = vi.hoisted(() => ({
  currentUser: { id: 'user-b', orgId: null },
}));

// ─── Mock @/lib/auth (used by plan-gates) ──────────────────────────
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

// ─── Mock @/lib/auth-middleware (withAuth passthrough) ─────────────
vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (
    _request: unknown,
    handler: (user: { id: string; orgId: string | null }) => Promise<unknown>
  ) => handler(state.currentUser),
}));

// ─── Mock @/lib/db ─────────────────────────────────────────────────
const dbMocks = vi.hoisted(() => ({
  report: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    deleteMany: vi.fn(),
  },
  lead: { findMany: vi.fn() },
  deal: { findMany: vi.fn() },
  outreachMessage: { findMany: vi.fn() },
  usageTracking: { upsert: vi.fn() },
  auditLog: { create: vi.fn().mockResolvedValue({}) },
  syncRun: { findMany: vi.fn().mockResolvedValue([]) },
  syncConflict: { count: vi.fn().mockResolvedValue(0) },
}));
vi.mock('@/lib/db', () => ({ db: dbMocks }));

// ─── Mock integration connection service (route dependency) ────────
const connMocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  activateConnection: vi.fn(),
  deleteConnection: vi.fn(),
  disconnectConnection: vi.fn(),
  pauseConnection: vi.fn(),
  resumeConnection: vi.fn(),
  updateConnection: vi.fn(),
}));
vi.mock('@/lib/integrations/connection-service', () => ({
  getConnection: connMocks.getConnection,
  activateConnection: connMocks.activateConnection,
  deleteConnection: connMocks.deleteConnection,
  disconnectConnection: connMocks.disconnectConnection,
  pauseConnection: connMocks.pauseConnection,
  resumeConnection: connMocks.resumeConnection,
  updateConnection: connMocks.updateConnection,
}));

// ─── Mock plan-gate dependencies (gates themselves stay REAL) ─────
vi.mock('@/lib/entitlement-service', () => ({
  checkEntitlement: vi.fn(() => ({ allowed: true })),
  hasFeatureAccess: vi.fn((plan: string, _feature: string) => plan === 'pro' || plan === 'elite'),
  getPlanLevel: vi.fn(() => 2),
  getUpgradeRequiredPlan: vi.fn(() => 'pro'),
}));
vi.mock('@/lib/platform-admin-policy', () => ({
  getEffectivePlan: vi.fn((u: { plan: string }) => u.plan),
  bypassEntitlementChecks: vi.fn(() => false),
}));
vi.mock('@/lib/credit-service', () => ({
  checkCreditSufficiency: vi.fn(async () => ({ sufficient: true, balance: 100, shortfall: 0 })),
  CREDIT_COSTS: { data_export: 5 },
  deductCredits: vi.fn(async () => ({})),
}));
vi.mock('@/lib/billing-audit', () => ({
  logEntitlementEvent: vi.fn(async () => ({})),
  logBillingEvent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/security/rate-limiter', () => ({
  withRateLimit: vi.fn(() => null),
}));

// ─── Import route handlers AFTER mocks are in place ────────────────
import { GET as listReports } from '@/app/api/reports/route';
import { GET as getReport } from '@/app/api/reports/[id]/route';
import { GET as getConnection } from '@/app/api/integrations/connections/[id]/route';
import { GET as exportData } from '@/app/api/export/route';

function makeRequest(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, { method: 'GET' });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.currentUser = { id: 'user-b', orgId: null };
  dbMocks.auditLog.create.mockResolvedValue({});
  dbMocks.syncRun.findMany.mockResolvedValue([]);
  dbMocks.syncConflict.count.mockResolvedValue(0);
});

// ┐
// │ reports — user-scoped list + per-id ownership
// ┘
describe('GET /api/reports — list is strictly userId-scoped', () => {
  it('queries reports with the authenticated user predicate', async () => {
    dbMocks.report.findMany.mockResolvedValue([]);
    dbMocks.report.count.mockResolvedValue(0);

    const res = await listReports(makeRequest('/api/reports'));

    expect(res.status).toBe(200);
    expect(dbMocks.report.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-b' }),
      })
    );
  });
});

describe('GET /api/reports/[id] — ownership verified before read', () => {
  function routeParams() {
    return { params: Promise.resolve({ id: 'report-a' }) };
  }

  it('403 for a report owned by another user', async () => {
    dbMocks.report.findUnique.mockResolvedValue({
      id: 'report-a',
      userId: 'user-a',
      name: 'Someone else’s report',
    });

    const res = await getReport(makeRequest('/api/reports/report-a'), routeParams());

    expect(res.status).toBe(403);
  });

  it('200 for the owning user', async () => {
    dbMocks.report.findUnique.mockResolvedValue({
      id: 'report-a',
      userId: 'user-b',
      name: 'My report',
    });

    const res = await getReport(makeRequest('/api/reports/report-a'), routeParams());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.id).toBe('report-a');
  });

  it('404 for a nonexistent report', async () => {
    dbMocks.report.findUnique.mockResolvedValue(null);
    const res = await getReport(makeRequest('/api/reports/nope'), {
      params: Promise.resolve({ id: 'nope' }),
    });
    expect(res.status).toBe(404);
  });
});

// ┐
// │ integrations — connection access is userId-scoped through the service
// ┘
describe('GET /api/integrations/connections/[id] — scoped via service predicate', () => {
  function routeParams() {
    return { params: Promise.resolve({ id: 'conn-a' }) };
  }

  it('routes the load through the userId-scoped service call', async () => {
    connMocks.getConnection.mockResolvedValue({ id: 'conn-a', name: 'HubSpot' });

    const res = await getConnection(makeRequest('/api/integrations/connections/conn-a'), routeParams());

    expect(res.status).toBe(200);
    expect(connMocks.getConnection).toHaveBeenCalledWith({
      connectionId: 'conn-a',
      userId: 'user-b',
    });
  });

  it('foreign/unknown connection id fails closed (404) and no sync runs leak', async () => {
    connMocks.getConnection.mockRejectedValue(new Error('Integration connection not found'));

    const res = await getConnection(makeRequest('/api/integrations/connections/conn-a'), routeParams());

    expect(res.status).toBe(404);
    expect(dbMocks.syncRun.findMany).not.toHaveBeenCalled();
    expect(dbMocks.syncConflict.count).not.toHaveBeenCalled();
  });

  it('own connection returns recent runs and pending conflict count', async () => {
    connMocks.getConnection.mockResolvedValue({ id: 'conn-a', name: 'HubSpot' });

    const res = await getConnection(makeRequest('/api/integrations/connections/conn-a'), routeParams());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.recentRuns).toEqual([]);
    expect(body.pendingConflicts).toBe(0);
    expect(dbMocks.syncRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { connectionId: 'conn-a' } })
    );
  });
});

// ┐
// │ export — plan gate + credit gate + user-scoped queries
// ┘
describe('GET /api/export — plan and credit gates (real plan-gates)', () => {
  beforeEach(() => {
    dbMocks.lead.findMany.mockResolvedValue([
      {
        businessName: 'Acme',
        ownerName: null,
        niche: null,
        country: null,
        city: null,
        stage: 'discovered',
        replyScore: 0,
        conversionScore: 0,
        urgencyScore: 0,
        revenuePotentialScore: 0,
        email: 'a@acme.com',
        phone: null,
        website: null,
        source: null,
        hasWebsite: false,
        websiteQuality: null,
        createdAt: new Date('2027-01-01T00:00:00Z'),
        updatedAt: new Date('2027-01-01T00:00:00Z'),
      },
    ]);
    dbMocks.usageTracking.upsert.mockResolvedValue({});
  });

  it('unauthenticated → 401', async () => {
    mockGetAuthUser.mockResolvedValue(null);
    const res = await exportData(makeRequest('/api/export?type=leads'));
    expect(res.status).toBe(401);
    expect(dbMocks.lead.findMany).not.toHaveBeenCalled();
  });

  it('free plan → 403 FEATURE_REQUIRED (no data query)', async () => {
    mockGetAuthUser.mockResolvedValue({
      id: 'user-b', email: 'u@x.com', name: 'U', role: 'member',
      plan: 'free', orgId: null, emailVerified: true, mfaEnabled: false, avatarUrl: null,
    });
    const res = await exportData(makeRequest('/api/export?type=leads'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('FEATURE_REQUIRED');
    expect(dbMocks.lead.findMany).not.toHaveBeenCalled();
  });

  it('pro plan with sufficient credits → 200 CSV, user-scoped query, credit deduction, usage tracked', async () => {
    mockGetAuthUser.mockResolvedValue({
      id: 'user-b', email: 'u@x.com', name: 'U', role: 'member',
      plan: 'pro', orgId: null, emailVerified: true, mfaEnabled: false, avatarUrl: null,
    });

    const res = await exportData(makeRequest('/api/export?type=leads'));

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    // Query must be scoped to the authenticated owner and active rows only
    expect(dbMocks.lead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-b', isActive: true },
      })
    );
    // Credits are deducted for the export action
    const { deductCredits } = await import('@/lib/credit-service');
    expect(deductCredits).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-b', action: 'data_export', cost: 5 })
    );
    // Usage tracking recorded
    expect(dbMocks.usageTracking.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId_feature_periodStart: expect.objectContaining({ userId: 'user-b', feature: 'data_export' }),
        }),
      })
    );
  });

  it('pro plan with insufficient credits → 402 INSUFFICIENT_CREDITS (fail-closed before query)', async () => {
    mockGetAuthUser.mockResolvedValue({
      id: 'user-b', email: 'u@x.com', name: 'U', role: 'member',
      plan: 'pro', orgId: null, emailVerified: true, mfaEnabled: false, avatarUrl: null,
    });
    const { checkCreditSufficiency } = await import('@/lib/credit-service');
    (checkCreditSufficiency as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      sufficient: false, balance: 2, shortfall: 3,
    });

    const res = await exportData(makeRequest('/api/export?type=leads'));

    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.code).toBe('INSUFFICIENT_CREDITS');
    expect(dbMocks.lead.findMany).not.toHaveBeenCalled();
  });
});
