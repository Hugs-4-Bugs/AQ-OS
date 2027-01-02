// ═══════════════════════════════════════════════════════════════════
// Unit Tests — GET /api/leads route params (NEW-01 #219 residual
// gap-fill)
// ═══════════════════════════════════════════════════════════════════
// The stage-family params (stage/stages/minReplyScore) are pinned by
// leads-metric-filters.test.ts, but the documented f0edae23d audit
// flagged the REMAINING route params as untested at the route level:
// search, niche, country (+aliases), city, source, hasEmail/hasPhone/
// hasWebsite, verificationStatus, websiteStatus, sortBy/sortOrder
// validation and page/limit pagination. This suite closes that
// residual: every param's documented where/orderBy/skip/take contract
// is asserted against the real route handler with a mocked DB.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { aliasesFor } from '@/lib/countries';

const state = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: null } as Record<string, unknown>,
  capturedWhere: null as Record<string, unknown> | null,
  capturedOrderBy: null as Record<string, unknown> | null,
  capturedSkip: null as number | null,
  capturedTake: null as number | null,
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth-middleware', () => ({
  withDualAuthPermission: vi.fn(
    async (
      _req: unknown,
      _perm: string,
      handler: (user: unknown, apiKey: null) => Promise<unknown>
    ) => handler(state.user, null)
  ),
}));

vi.mock('@/lib/observability/middleware', () => ({
  withMonitoring: vi.fn((fn: unknown) => fn),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findMany: vi.fn(async (args: Record<string, unknown>) => {
        state.capturedWhere = args.where as Record<string, unknown>;
        state.capturedOrderBy = args.orderBy as Record<string, unknown>;
        state.capturedSkip = (args.skip as number | undefined) ?? null;
        state.capturedTake = (args.take as number | undefined) ?? null;
        return state.rows;
      }),
      count: vi.fn(async () => state.rows.length),
    },
  },
}));

import { GET } from '@/app/api/leads/route';

function makeRequest(query: string): Request {
  return new Request(`http://localhost/api/leads${query}`);
}

beforeEach(() => {
  state.capturedWhere = null;
  state.capturedOrderBy = null;
  state.capturedSkip = null;
  state.capturedTake = null;
  state.user = { id: 'user-1', orgId: null };
});

describe('GET /api/leads — full route-param contract (session auth → own leads only)', () => {
  it('scopes every query to the session user (multi-tenant isolation)', async () => {
    const res = await GET(makeRequest('') as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    expect(state.capturedWhere).toEqual({ userId: 'user-1' });
  });

  it('search → OR over businessName/ownerName/email/city/niche inside AND', async () => {
    await GET(makeRequest('?search=dental') as unknown as Parameters<typeof GET>[0]);
    const where = state.capturedWhere as Record<string, unknown>;
    expect(where.AND).toEqual([
      {
        OR: [
          { businessName: { contains: 'dental' } },
          { ownerName: { contains: 'dental' } },
          { email: { contains: 'dental' } },
          { city: { contains: 'dental' } },
          { niche: { contains: 'dental' } },
        ],
      },
    ]);
  });

  it('niche → contains filter', async () => {
    await GET(makeRequest('?niche=clinic') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({
      userId: 'user-1',
      niche: { contains: 'clinic' },
    });
  });

  it('country → alias-tolerant OR (canonical + every known alias)', async () => {
    await GET(makeRequest('?country=United States') as unknown as Parameters<typeof GET>[0]);
    const where = state.capturedWhere as Record<string, unknown>;
    const expected = aliasesFor('United States').map((v) => ({ country: { contains: v } }));
    expect(where.AND).toEqual([{ OR: expected }]);
    expect(expected.length).toBeGreaterThan(1); // alias really expanded
  });

  it('city → contains filter', async () => {
    await GET(makeRequest('?city=Mumbai') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({ city: { contains: 'Mumbai' } });
  });

  it('source → exact filter (source tracking)', async () => {
    await GET(makeRequest('?source=apollo') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({ source: 'apollo' });
  });

  it('hasEmail=true → email not-null; hasEmail=false applies no filter', async () => {
    await GET(makeRequest('?hasEmail=true') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({ email: { not: null } });

    state.capturedWhere = null;
    await GET(makeRequest('?hasEmail=false') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).not.toHaveProperty('email');
  });

  it('hasPhone=true → phone not-null', async () => {
    await GET(makeRequest('?hasPhone=true') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({ phone: { not: null } });
  });

  it('hasWebsite=true → website not-null + hasWebsite flag', async () => {
    await GET(makeRequest('?hasWebsite=true') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedWhere).toMatchObject({
      hasWebsite: true,
      website: { not: null },
    });
  });

  it('verificationStatus / websiteStatus → exact filters', async () => {
    await GET(
      makeRequest('?verificationStatus=verified&websiteStatus=live') as unknown as Parameters<typeof GET>[0]
    );
    expect(state.capturedWhere).toMatchObject({
      verificationStatus: 'verified',
      websiteStatus: 'live',
    });
  });

  it('sortBy accepts a whitelisted field with the requested order', async () => {
    await GET(
      makeRequest('?sortBy=replyScore&sortOrder=asc') as unknown as Parameters<typeof GET>[0]
    );
    expect(state.capturedOrderBy).toEqual({ replyScore: 'asc' });
  });

  it('sortBy rejects a non-whitelisted field (falls back to createdAt desc)', async () => {
    await GET(
      makeRequest('?sortBy=password;drop&sortOrder=sideways') as unknown as Parameters<typeof GET>[0]
    );
    expect(state.capturedOrderBy).toEqual({ createdAt: 'desc' });
  });

  it('page/limit → skip/take pagination with the 100-row cap and page floor', async () => {
    await GET(makeRequest('?page=3&limit=50') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedSkip).toBe(100);
    expect(state.capturedTake).toBe(50);

    state.capturedWhere = null;
    await GET(makeRequest('?limit=5000') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedTake).toBe(100); // capped

    state.capturedWhere = null;
    await GET(makeRequest('?page=0&limit=0') as unknown as Parameters<typeof GET>[0]);
    expect(state.capturedSkip).toBe(0); // page floors at 1
    expect(state.capturedTake).toBe(1); // limit floors at 1
  });

  it('pagination metadata reflects the filtered count', async () => {
    state.rows = [{ id: 'a' }, { id: 'b' }];
    const res = await GET(makeRequest('?limit=1') as unknown as Parameters<typeof GET>[0]);
    const data = await res.json();
    expect(data.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    state.rows = [];
  });
});
