// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Public API v1 Lead Queries (NEW-07)
// Covers: filter whitelisting, pagination bounds, tenant isolation for
// personal vs workspace keys, lead create (happy path, plan quota,
// validation) and serialization to plain JSON-safe objects.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    leadActivity: { findMany: vi.fn(), count: vi.fn() },
    deal: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    meeting: { findMany: vi.fn(), count: vi.fn(), findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn() },
  },
}));

vi.mock('@/lib/api-key-service', () => ({
  checkApiKeyLeadLimit: vi.fn().mockResolvedValue({ allowed: true, limit: 500, used: 0, remaining: 500 }),
}));

import {
  v1ListLeads,
  v1GetLead,
  v1CreateLead,
  v1ListLeadActivities,
  v1ListMeetings,
  v1GetMeeting,
  v1ListDeals,
  v1GetDeal,
  v1GetWorkspace,
  V1ApiError,
} from '@/lib/api-v1/lead-queries';
import { db } from '@/lib/db';
import { checkApiKeyLeadLimit } from '@/lib/api-key-service';

const mockDb = db as any;
const mockLeadLimit = checkApiKeyLeadLimit as ReturnType<typeof vi.fn>;

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    apiKeyId: 'key-1',
    userId: 'user-1',
    orgId: null as string | null,
    environment: 'live',
    scopes: ['leads.read'],
    rateLimitPerHour: 1000,
    requestId: 'req-1',
    ...overrides,
  } as any;
}

const leadRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'lead-1',
  businessName: 'Cafe One',
  ownerName: 'Ana',
  website: 'https://cafe.one',
  email: 'ana@cafe.one',
  phone: '+15550100',
  city: 'Lisbon',
  country: 'Portugal',
  niche: 'cafes',
  stage: 'contacted',
  tags: '["vip"]',
  rating: 4.5,
  source: 'api_v1',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.lead.findMany.mockResolvedValue([]);
  mockDb.lead.count.mockResolvedValue(0);
  mockDb.lead.findFirst.mockResolvedValue(null);
  mockDb.lead.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
    leadRow({ ...data, tags: '[]' })
  );
  mockDb.user.findUnique.mockResolvedValue({ plan: 'pro', subscriptions: [] });
  mockLeadLimit.mockResolvedValue({ allowed: true, limit: 500, used: 0, remaining: 500 });
});

describe('v1ListLeads — tenant scoping and filters', () => {
  it('scopes a personal key to its owner only', async () => {
    await v1ListLeads({ apiKeyContext: makeContext() });
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.orgId).toBeUndefined();
    expect(where.isActive).toBe(true);
    expect(where.deletedAt).toBeNull();
  });

  it('scopes a workspace-bound key to the organization', async () => {
    await v1ListLeads({ apiKeyContext: makeContext({ orgId: 'org-1' }) });
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where.orgId).toBe('org-1');
    expect(where.userId).toBeUndefined();
  });

  it('applies only whitelisted filters', async () => {
    await v1ListLeads({
      apiKeyContext: makeContext(),
      filters: { stage: 'contacted', search: 'cafe', city: 'Lisbon', country: 'Portugal', email: 'ana@', tags: 'vip' },
    });
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where.stage).toBe('contacted');
    expect(where.businessName).toEqual({ contains: 'cafe' });
    expect(where.city).toEqual({ contains: 'Lisbon' });
    expect(where.country).toEqual({ contains: 'Portugal' });
    expect(where.email).toEqual({ contains: 'ana@' });
    expect(where.tags).toEqual({ contains: '"vip"' });
    // No arbitrary keys leak into the where clause.
    expect(Object.keys(where).sort()).toEqual(
      ['businessName', 'city', 'country', 'deletedAt', 'email', 'isActive', 'stage', 'tags', 'userId'].sort()
    );
  });

  it('bounds pagination (limit clamped to 100, offset floor 0, defaults 20/0)', async () => {
    await v1ListLeads({ apiKeyContext: makeContext(), pagination: { limit: 500, offset: 99 } });
    expect(mockDb.lead.findMany.mock.calls[0][0].take).toBe(100);
    expect(mockDb.lead.findMany.mock.calls[0][0].skip).toBe(99);

    await v1ListLeads({ apiKeyContext: makeContext() });
    expect(mockDb.lead.findMany.mock.calls[1][0].take).toBe(20);
    expect(mockDb.lead.findMany.mock.calls[1][0].skip).toBe(0);
  });

  it('rejects a non-whitelisted orderBy field with VALIDATION_ERROR', async () => {
    await expect(
      v1ListLeads({ apiKeyContext: makeContext(), orderBy: 'secretColumn' as any })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
  });

  it('returns plain serializable leads (ISO dates, parsed tags) and total', async () => {
    mockDb.lead.findMany.mockResolvedValue([leadRow()]);
    mockDb.lead.count.mockResolvedValue(1);
    const result = await v1ListLeads({ apiKeyContext: makeContext() });
    expect(result.leads).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.leads[0].createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(result.leads[0].tags).toEqual(['vip']);
    // No Date instances anywhere in the serialized lead.
    expect(JSON.parse(JSON.stringify(result.leads[0])).createdAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('v1GetLead — tenant isolation', () => {
  it('looks up the lead within the key tenant and returns it serialized', async () => {
    mockDb.lead.findFirst.mockResolvedValue(leadRow());
    const lead = await v1GetLead('lead-1', makeContext());
    expect(mockDb.lead.findFirst.mock.calls[0][0].where).toEqual({
      id: 'lead-1',
      userId: 'user-1',
      isActive: true,
      deletedAt: null,
    });
    expect(lead?.id).toBe('lead-1');
  });

  it('returns null for a lead outside the tenant (no data leak)', async () => {
    mockDb.lead.findFirst.mockResolvedValue(null); // tenant-filtered query finds nothing
    const lead = await v1GetLead('lead-other-tenant', makeContext());
    expect(lead).toBeNull();
  });
});

describe('v1CreateLead', () => {
  it('creates a lead with normalized data and tenant stamps on the happy path', async () => {
    const { lead } = await v1CreateLead(
      { businessName: '  Cafe Two  ', website: ' https://two.example ', email: 'a@b.co', city: 'Porto' },
      makeContext()
    );
    expect(mockLeadLimit).toHaveBeenCalledWith('key-1', 'pro');
    const data = mockDb.lead.create.mock.calls[0][0].data;
    expect(data.businessName).toBe('Cafe Two');
    expect(data.website).toBe('https://two.example');
    expect(data.email).toBe('a@b.co');
    expect(data.city).toBe('Porto');
    expect(data.stage).toBe('discovered');
    expect(data.userId).toBe('user-1');
    expect(data.orgId).toBeUndefined();
    expect(lead.id).toBe('lead-1');
  });

  it('stamps the org for a workspace-bound key (and still the owning user)', async () => {
    await v1CreateLead({ businessName: 'Org Lead' }, makeContext({ orgId: 'org-9' }));
    const data = mockDb.lead.create.mock.calls[0][0].data;
    expect(data.orgId).toBe('org-9');
    expect(data.userId).toBe('user-1');
  });

  it('rejects honestly with 403 LEAD_LIMIT_EXCEEDED before any create', async () => {
    mockLeadLimit.mockResolvedValue({ allowed: false, limit: 50, used: 50, remaining: 0 });
    await expect(v1CreateLead({ businessName: 'X' }, makeContext())).rejects.toMatchObject({
      status: 403,
      code: 'LEAD_LIMIT_EXCEEDED',
    });
    expect(mockDb.lead.create).not.toHaveBeenCalled();
  });

  it('rejects a missing/empty businessName with 400 VALIDATION_ERROR', async () => {
    await expect(v1CreateLead({ businessName: '   ' }, makeContext())).rejects.toBeInstanceOf(V1ApiError);
    await expect(v1CreateLead({ businessName: undefined }, makeContext())).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
  });

  it('rejects non-string optional fields with 400 VALIDATION_ERROR', async () => {
    await expect(
      v1CreateLead({ businessName: 'Ok', website: 12345 }, makeContext())
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(mockDb.lead.create).not.toHaveBeenCalled();
  });

  it('resolves the plan from the active subscription when present', async () => {
    mockDb.user.findUnique.mockResolvedValue({
      plan: 'free',
      subscriptions: [{ plan: 'elite' }],
    });
    await v1CreateLead({ businessName: 'Plan Check' }, makeContext());
    expect(mockLeadLimit).toHaveBeenCalledWith('key-1', 'elite');
  });
});

describe('v1ListLeadActivities — ownership check', () => {
  it('returns activities with ISO dates for an owned lead', async () => {
    mockDb.lead.findFirst.mockResolvedValue({ id: 'lead-1' });
    mockDb.leadActivity.findMany.mockResolvedValue([
      { id: 'act-1', type: 'stage_change', description: 'moved', createdAt: new Date('2026-02-01T00:00:00Z') },
    ]);
    mockDb.leadActivity.count.mockResolvedValue(1);

    const result = await v1ListLeadActivities('lead-1', makeContext());
    expect(result.activities).toEqual([
      { id: 'act-1', type: 'stage_change', description: 'moved', createdAt: '2026-02-01T00:00:00.000Z' },
    ]);
    expect(result.total).toBe(1);
  });

  it('returns an empty result when the lead is not visible to the key', async () => {
    mockDb.lead.findFirst.mockResolvedValue(null);
    const result = await v1ListLeadActivities('lead-foreign', makeContext());
    expect(result.activities).toEqual([]);
    expect(mockDb.leadActivity.findMany).not.toHaveBeenCalled();
  });
});

describe('meetings and deals — scoping and serialization', () => {
  const meetingRow = {
    id: 'meet-1',
    title: 'Intro call',
    description: null,
    meetingType: 'video',
    platform: 'google_meet',
    meetingUrl: null,
    status: 'scheduled',
    startDateTime: new Date('2026-03-01T10:00:00Z'),
    endDateTime: new Date('2026-03-01T11:00:00Z'),
    timezone: 'UTC',
    leadId: 'lead-1',
    dealId: null,
    createdAt: new Date('2026-02-01T00:00:00Z'),
  };

  it('v1ListMeetings scopes by the key tenant and serializes dates', async () => {
    mockDb.meeting.findMany.mockResolvedValue([meetingRow]);
    mockDb.meeting.count.mockResolvedValue(1);
    const result = await v1ListMeetings(makeContext({ orgId: 'org-2' }), { limit: 1, offset: 0 });
    expect(mockDb.meeting.findMany.mock.calls[0][0].where).toEqual({ orgId: 'org-2' });
    expect(result.meetings[0].startDateTime).toBe('2026-03-01T10:00:00.000Z');
  });

  it('v1GetMeeting returns null outside the tenant', async () => {
    mockDb.meeting.findFirst.mockResolvedValue(null);
    expect(await v1GetMeeting('meet-x', makeContext())).toBeNull();
    expect(mockDb.meeting.findFirst.mock.calls[0][0].where).toEqual({ id: 'meet-x', userId: 'user-1' });
  });

  it('v1ListDeals and v1GetDeal scope by the key tenant', async () => {
    const dealRow = {
      id: 'deal-1',
      title: 'Website',
      status: 'sent',
      projectType: 'website',
      projectScope: null,
      proposedPrice: 1000,
      finalPrice: null,
      currency: 'USD',
      implementationTimeline: null,
      leadId: 'lead-1',
      createdAt: new Date('2026-02-01T00:00:00Z'),
      updatedAt: new Date('2026-02-02T00:00:00Z'),
    };
    mockDb.deal.findMany.mockResolvedValue([dealRow]);
    mockDb.deal.count.mockResolvedValue(1);
    const listed = await v1ListDeals(makeContext());
    expect(mockDb.deal.findMany.mock.calls[0][0].where).toEqual({ userId: 'user-1' });
    expect(listed.deals[0].createdAt).toBe('2026-02-01T00:00:00.000Z');

    mockDb.deal.findFirst.mockResolvedValue(dealRow);
    const single = await v1GetDeal('deal-1', makeContext());
    expect(mockDb.deal.findFirst.mock.calls[0][0].where).toEqual({ id: 'deal-1', userId: 'user-1' });
    expect(single?.id).toBe('deal-1');
  });
});

describe('v1GetWorkspace — honest minimal descriptor', () => {
  it('returns the resolved plan and null organization for a personal key', async () => {
    mockDb.user.findUnique.mockResolvedValue({ plan: 'pro', subscriptions: [] });
    const ws = await v1GetWorkspace(makeContext());
    expect(ws.plan).toBe('pro');
    expect(ws.organization).toBeNull();
    expect(ws.apiKey.id).toBe('key-1');
    expect(ws.apiKey.scopes).toEqual(['leads.read']);
  });

  it('returns the workspace name for an org-bound key', async () => {
    mockDb.user.findUnique.mockResolvedValue({ plan: 'free', subscriptions: [{ plan: 'elite' }] });
    mockDb.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Acme Workspace' });
    const ws = await v1GetWorkspace(makeContext({ orgId: 'org-1' }));
    expect(ws.plan).toBe('elite');
    expect(ws.organization).toEqual({ id: 'org-1', name: 'Acme Workspace' });
  });
});
