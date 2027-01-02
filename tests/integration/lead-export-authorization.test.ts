// ═══════════════════════════════════════════════════════════════════
// Integration Tests: Lead Export Authorization (W1-D)
// GET /api/leads/export — plan gating (data_export), workspace
// scoping by role (owner/admin/member/viewer), cross-workspace
// denial, identifier-manipulation resistance, bulk caps with honest
// truncation headers, sensitive-export audit events, and the JSON
// field whitelist.
//
// All externals are mocked: Prisma (in-memory lead store) and auth
// middleware. No real DB, no real credits, no real emails.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Shrink the export cap for this suite BEFORE the service module is
// imported (the constant is read once at import time).
const { mockUser } = vi.hoisted(() => {
  process.env.EXPORT_MAX_ROWS = '3';
  return { mockUser: { value: null as null | Record<string, unknown> } };
});

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    user: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    // Current model (src/lib/workspace-context.ts getActiveWorkspaceIdForUser):
    // export scope = user record (orgId + isActive) agreed by an ACTIVE
    // orgMember row. Membership rows are part of the fixture.
    orgMember: {
      findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    lead: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    auditLog: { create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    $transaction: vi.fn((fn: unknown) => (typeof fn === 'function' ? (fn as () => unknown)() : fn)),
  },
}));

const { withAuthMock } = vi.hoisted(() => ({
  withAuthMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/auth-middleware', () => ({ withAuth: withAuthMock }));

import { GET } from '@/app/api/leads/export/route';
import { EXPORT_HEADERS } from '@/lib/lead-import-export-service';
import { ENTITLEMENTS } from '@/lib/entitlement-service';

// ── Fixtures ─────────────────────────────────────────────────────

const ORG_A = 'org_alpha';
const ORG_B = 'org_beta';

const orgUsers = {
  owner: { id: 'u_owner', plan: 'pro', orgId: ORG_A, role: 'owner', email: 'owner@alpha.test' },
  admin: { id: 'u_admin', plan: 'pro', orgId: ORG_A, role: 'admin', email: 'admin@alpha.test' },
  member: { id: 'u_member', plan: 'pro', orgId: ORG_A, role: 'member', email: 'member@alpha.test' },
  viewer: { id: 'u_viewer', plan: 'pro', orgId: ORG_A, role: 'viewer', email: 'viewer@alpha.test' },
  solo: { id: 'u_solo', plan: 'pro', orgId: null, role: 'user', email: 'solo@personal.test' },
  outsider: { id: 'u_outsider', plan: 'pro', orgId: ORG_B, role: 'owner', email: 'owner@beta.test' },
  freemium: { id: 'u_free', plan: 'free', orgId: ORG_A, role: 'member', email: 'free@alpha.test' },
  starter: { id: 'u_starter', plan: 'starter', orgId: ORG_A, role: 'member', email: 'starter@alpha.test' },
  elite: { id: 'u_elite', plan: 'elite', orgId: ORG_A, role: 'admin', email: 'elite@alpha.test' },
};

const usersById = new Map(Object.values(orgUsers).map((u) => [u.id, { ...u }]));

interface LeadRow {
  id: string;
  userId: string;
  orgId: string | null;
  businessName: string;
  email: string | null;
  phone: string | null;
  stage: string;
  isActive: boolean;
  createdAt: Date;
  notes: string;
  sourceUrl: string | null;
  ownerName: string | null;
  website: string | null;
  linkedin: string | null;
  instagram: string | null;
  facebook: string | null;
  whatsapp: string | null;
  city: string | null;
  country: string | null;
  niche: string | null;
  employeeCount: string | null;
  employeeRange: string | null;
  rating: number | null;
  reviews: number | null;
  source: string | null;
  estimatedQuality: string | null;
  estimatedRevenue: string | null;
  replyScore: number | null;
  conversionScore: number | null;
  urgencyScore: number | null;
  revenuePotentialScore: number | null;
  hasWebsite: boolean | null;
  websiteQuality: string | null;
  websiteStatus: string | null;
  verificationStatus: string | null;
  scoreReasoning: string | null;
  opportunityNotes: string | null;
  discoveredVia: string | null;
}

function lead(partial: Partial<LeadRow> & { id: string; userId: string; orgId: string | null; businessName: string }): LeadRow {
  return {
    email: null, phone: null, stage: 'discovered', isActive: true,
    createdAt: new Date('2026-01-01T00:00:00Z'), notes: '', sourceUrl: null,
    ownerName: null, website: null, linkedin: null, instagram: null, facebook: null,
    whatsapp: null, city: null, country: null, niche: null, employeeCount: null,
    employeeRange: null, rating: null, reviews: null, source: null,
    estimatedQuality: null, estimatedRevenue: null, replyScore: null,
    conversionScore: null, urgencyScore: null, revenuePotentialScore: null,
    hasWebsite: null, websiteQuality: null, websiteStatus: null,
    verificationStatus: null, scoreReasoning: null, opportunityNotes: null,
    discoveredVia: null,
    ...partial,
  };
}

const leads: LeadRow[] = [
  lead({ id: 'l_a1', userId: 'u_owner', orgId: ORG_A, businessName: 'Alpha One', email: 'a1@alpha.test', createdAt: new Date('2026-03-03T00:00:00Z') }),
  lead({ id: 'l_a2', userId: 'u_member', orgId: ORG_A, businessName: 'Alpha Two', stage: 'contacted', createdAt: new Date('2026-02-02T00:00:00Z') }),
  lead({ id: 'l_a3', userId: 'u_owner', orgId: ORG_A, businessName: 'Alpha Three', createdAt: new Date('2026-01-05T00:00:00Z') }),
  lead({ id: 'l_a4', userId: 'u_member', orgId: ORG_A, businessName: 'Alpha Four', createdAt: new Date('2026-01-04T00:00:00Z') }),
  lead({ id: 'l_a5', userId: 'u_member', orgId: ORG_A, businessName: 'Alpha Five', createdAt: new Date('2026-01-03T00:00:00Z') }),
  lead({ id: 'l_b1', userId: 'u_outsider', orgId: ORG_B, businessName: 'Beta Secret One', email: 'secret@beta.test' }),
  lead({ id: 'l_b2', userId: 'u_outsider', orgId: ORG_B, businessName: 'Beta Secret Two' }),
  lead({ id: 'l_s1', userId: 'u_solo', orgId: null, businessName: 'Solo Personal Lead' }),
  lead({ id: 'l_s2', userId: 'u_solo', orgId: null, businessName: 'Solo Personal Lead Two' }),
  // Inactive rows must never be exported
  lead({ id: 'l_a9', userId: 'u_owner', orgId: ORG_A, businessName: 'Alpha Deleted', isActive: false }),
];

function applyWhere(where: Record<string, unknown>): LeadRow[] {
  return leads.filter((l) => {
    if (where.isActive !== undefined && l.isActive !== where.isActive) return false;
    if (where.orgId !== undefined && l.orgId !== where.orgId) return false;
    if (where.userId !== undefined && l.userId !== where.userId) return false;
    if (where.stage !== undefined && l.stage !== where.stage) return false;
    return true;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.EXPORT_MAX_ROWS = '3';
  mockUser.value = null;
  withAuthMock.mockImplementation(async (_req: unknown, handler: (u: unknown) => Promise<Response>) =>
    handler(mockUser.value)
  );
  // getActiveWorkspaceIdForUser: db.user.findUnique({ select: { orgId, isActive } })
  // — the user record itself must be active and carry the org pointer.
  mockDb.user.findUnique.mockImplementation(({ where }: { where: { id: string } }) => {
    const u = usersById.get(where.id);
    return u ? { orgId: u.orgId, isActive: true } : null;
  });
  // getActiveWorkspaceIdForUser: db.orgMember.findFirst({ status: 'active' })
  // — an active membership row that agrees with the user's own org pointer
  // grants workspace scope; suspended/removed memberships return null.
  mockDb.orgMember.findFirst.mockImplementation(
    ({ where }: { where: { userId: string; orgId: string; status?: string } }) => {
      const u = usersById.get(where.userId);
      if (u && u.orgId && u.orgId === where.orgId && where.status === 'active') {
        return { orgId: u.orgId };
      }
      return null;
    }
  );
  mockDb.lead.count.mockImplementation(({ where }: { where: Record<string, unknown> }) => applyWhere(where).length);
  mockDb.lead.findMany.mockImplementation(({ where, skip, take }: { where: Record<string, unknown>; skip: number; take: number }) =>
    applyWhere(where).slice(skip, skip + take)
  );
  mockDb.auditLog.create.mockResolvedValue({});
});

function exportRequest(user: (typeof orgUsers)[keyof typeof orgUsers], query = '') {
  mockUser.value = user;
  return new Request(`http://localhost:3000/api/leads/export${query}`, { method: 'GET' }) as any;
}

// ── Plan gating ──────────────────────────────────────────────────

describe('plan entitlement gate (data_export)', () => {
  it('blocks free and starter plans (403) with no lead data touched', async () => {
    for (const key of ['freemium', 'starter'] as const) {
      const res = await GET(exportRequest(orgUsers[key]));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('PLAN_REQUIRED');
      expect(body.feature).toBe('data_export');
    }
    expect(mockDb.lead.count).not.toHaveBeenCalled();
    expect(mockDb.lead.findMany).not.toHaveBeenCalled();
  });

  it('allows pro and elite (matches the ENTITLEMENTS matrix)', async () => {
    expect(ENTITLEMENTS.pro.data_export.enabled).toBe(true);
    expect(ENTITLEMENTS.elite.data_export.enabled).toBe(true);
    expect(ENTITLEMENTS.free.data_export.enabled).toBe(false);
    expect(ENTITLEMENTS.starter.data_export.enabled).toBe(false);
    for (const key of ['owner', 'elite'] as const) {
      const res = await GET(exportRequest(orgUsers[key]));
      expect(res.status).toBe(200);
    }
  });
});

// ── Workspace scoping by role ────────────────────────────────────

describe('workspace scoping (owner vs workspace members)', () => {
  it.each(['owner', 'admin', 'member', 'viewer'] as const)(
    'org %s: exports the ORGANIZATION lead set (same data, workspace-scoped)',
    async (role) => {
      const res = await GET(exportRequest(orgUsers[role]));
      expect(res.status).toBe(200);
      const csv = await res.text();
      // All org-A leads the caller is entitled to (workspace-wide), ordered
      // by createdAt desc; the cap (3) trims the set.
      expect(csv).toContain('Alpha One');
      expect(csv).not.toContain('Solo Personal Lead');
      // The where clause was derived from the caller's OWN org record
      const where = mockDb.lead.count.mock.calls[0][0].where;
      expect(where.orgId).toBe(ORG_A);
      expect(where.userId).toBeUndefined();
    }
  );

  it('user WITHOUT an org exports only their personal leads', async () => {
    const res = await GET(exportRequest(orgUsers.solo));
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).toContain('Solo Personal Lead');
    expect(csv).not.toContain('Alpha One');
    expect(csv).not.toContain('Beta Secret');
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where.userId).toBe('u_solo');
    expect(where.orgId).toBeUndefined();
  });
});

// ── Cross-workspace denial & identifier manipulation ──────────────

describe('cross-workspace denial and identifier manipulation', () => {
  it('an org-A member NEVER receives org-B leads', async () => {
    const res = await GET(exportRequest(orgUsers.member));
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).not.toContain('Beta Secret');
    expect(csv).not.toContain('secret@beta.test');
  });

  it('orgId/userId/ids query params cannot widen the scope (structurally ignored)', async () => {
    const res = await GET(
      exportRequest(orgUsers.member, `?orgId=${ORG_B}&userId=u_outsider&ids=l_b1,l_b2&leadIds=l_b1`)
    );
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).not.toContain('Beta Secret');
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where.orgId).toBe(ORG_A);
    expect(where.userId).toBeUndefined();
  });

  it('inactive leads are never exported', async () => {
    const res = await GET(exportRequest(orgUsers.owner));
    const csv = await res.text();
    expect(csv).not.toContain('Alpha Deleted');
  });

  it('stage filters apply server-side', async () => {
    const res = await GET(exportRequest(orgUsers.owner, '?stage=contacted'));
    expect(res.status).toBe(200);
    const csv = await res.text();
    expect(csv).toContain('Alpha Two');
    expect(csv).not.toContain('Alpha One');
  });
});

// ── Bulk caps & honest truncation ────────────────────────────────

describe('bulk export caps', () => {
  it('caps rows and DISCLOSES truncation via headers (no silent trimming)', async () => {
    const res = await GET(exportRequest(orgUsers.owner)); // 5 active org-A leads, cap 3
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Record-Count')).toBe('3');
    expect(res.headers.get('X-Total-Matching')).toBe('5');
    expect(res.headers.get('X-Export-Truncated')).toBe('true');
    expect(res.headers.get('X-Export-Note')).toBeTruthy();
    const csv = await res.text();
    expect(csv.split('\n')).toHaveLength(4); // header + 3 rows
    // Exported set is the NEWEST rows (createdAt desc)
    expect(csv).toContain('Alpha One');
    expect(csv).not.toContain('Alpha Five'); // oldest, trimmed by the cap
  });

  it('untruncated exports omit the truncation header', async () => {
    const res = await GET(exportRequest(orgUsers.solo)); // 2 personal leads < cap
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Record-Count')).toBe('2');
    expect(res.headers.get('X-Total-Matching')).toBe('2');
    expect(res.headers.get('X-Export-Truncated')).toBeNull();
  });
});

// ── JSON field whitelist ─────────────────────────────────────────

describe('JSON export field whitelist', () => {
  it('returns ONLY whitelisted columns — no internal ids/tenant fields', async () => {
    const res = await GET(exportRequest(orgUsers.member, '?format=json'));
    expect(res.status).toBe(200);
    const body = await res.json();
    const rows = JSON.parse(
      typeof body === 'string' ? body : JSON.stringify(body)
    );
    expect(Array.isArray(rows)).toBe(true);
    for (const row of rows) {
      for (const key of Object.keys(row)) {
        expect(EXPORT_HEADERS).toContain(key);
      }
      expect(Object.keys(row)).not.toContain('id');
      expect(Object.keys(row)).not.toContain('orgId');
      expect(Object.keys(row)).not.toContain('userId');
    }
  });
});

// ── Audit events ─────────────────────────────────────────────────

describe('sensitive export audit events', () => {
  it.each([
    ['csv', ''],
    ['json', '?format=json'],
  ])('%s export writes an export_generated audit event with tenant scope', async (format, query) => {
    const res = await GET(exportRequest(orgUsers.member, query));
    expect(res.status).toBe(200);
    expect(mockDb.auditLog.create).toHaveBeenCalledTimes(1);
    const call = mockDb.auditLog.create.mock.calls[0][0];
    expect(call.data.userId).toBe('u_member');
    expect(call.data.action).toBe('export_generated');
    expect(call.data.resource).toBe('lead');
    const details = JSON.parse(call.data.details);
    expect(details.format).toBe(format);
    expect(details.scopedTo).toBe('organization');
    expect(details.orgId).toBe(ORG_A);
    expect(details.recordCount).toBe(3);
    expect(details.totalMatching).toBe(5);
    expect(details.truncated).toBe(true);
  });

  it('personal exports are audited as user-scoped', async () => {
    const res = await GET(exportRequest(orgUsers.solo));
    expect(res.status).toBe(200);
    const details = JSON.parse(mockDb.auditLog.create.mock.calls[0][0].data.details);
    expect(details.scopedTo).toBe('user');
    expect(details.orgId).toBeUndefined();
  });
});

// ── Empty result ─────────────────────────────────────────────────

describe('empty exports', () => {
  it('returns a clear 400 when no leads match', async () => {
    mockDb.lead.count.mockReturnValue(0);
    mockDb.lead.findMany.mockReturnValue([]);
    const res = await GET(exportRequest(orgUsers.owner));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/No leads found/i);
  });
});
