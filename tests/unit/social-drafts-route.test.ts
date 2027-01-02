// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: GET /api/social/drafts route (#228
// closure gap-fill)
//
// Pins the queue-lifecycle surface at the route boundary:
//   - the unfiltered list response now carries `queueStats`
//     (total + counts by platform/status) for the searchable queue
//     view — previously getSocialDraftQueueStats was dead code
//   - filtered lists (platform/status) do NOT pay the groupBy cost
//   - invalid platform/status still fail with the documented 400s
//   - a queueStats failure never breaks the list (best-effort)
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: 'org-1', email: 'a@b.co' },
  listResult: { drafts: [{ id: 'd1', platform: 'linkedin' }], total: 1 },
  statsResult: { total: 1, byStatus: [{ platform: 'linkedin', status: 'draft', _count: { _all: 1 } }] },
  statsImpl: null as null | (() => Promise<unknown>),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (
      _req: unknown,
      handler: (user: Record<string, unknown>) => Promise<unknown>
    ) => handler(state.user)
  ),
}));

vi.mock('@/lib/social/social-draft-service', () => ({
  SOCIAL_PLATFORMS: ['linkedin', 'instagram'],
  SOCIAL_DRAFT_STATUSES: ['draft', 'pending_approval', 'approved', 'rejected', 'handed_off'],
  createSocialDraft: vi.fn(),
  listSocialDrafts: vi.fn(async (input: Record<string, unknown>) => {
    state.listResult = { ...state.listResult, ...(input as object) } as typeof state.listResult;
    return state.listResult;
  }),
  getSocialDraftQueueStats: vi.fn(async () => {
    if (state.statsImpl) return state.statsImpl();
    return state.statsResult;
  }),
}));

import { GET } from '@/app/api/social/drafts/route';

function makeRequest(query = ''): Request {
  return new Request(`http://localhost/api/social/drafts${query}`);
}

beforeEach(() => {
  state.statsImpl = null;
});

describe('GET /api/social/drafts — queue stats + filters', () => {
  it('returns queueStats (total + by platform/status) for the unfiltered queue view', async () => {
    const res = await GET(makeRequest() as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.queueStats).toEqual(state.statsResult);
    expect(data.drafts).toEqual([{ id: 'd1', platform: 'linkedin' }]);
  });

  it('omits queueStats for a platform-filtered list (no groupBy cost per filter)', async () => {
    const res = await GET(makeRequest('?platform=linkedin') as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.queueStats).toBeUndefined();
  });

  it('omits queueStats for a status-filtered list', async () => {
    const res = await GET(makeRequest('?status=draft') as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.queueStats).toBeUndefined();
  });

  it('rejects an invalid platform with the documented 400 (the UI uses a dropdown)', async () => {
    const res = await GET(makeRequest('?platform=face') as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('platform must be one of');
  });

  it('rejects an invalid status with the documented 400', async () => {
    const res = await GET(makeRequest('?status=nope') as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('status must be one of');
  });

  it('a queueStats failure never breaks the list (best-effort counts)', async () => {
    state.statsImpl = async () => {
      throw new Error('simulated groupBy outage');
    };
    const res = await GET(makeRequest() as unknown as Parameters<typeof GET>[0]);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.drafts).toEqual([{ id: 'd1', platform: 'linkedin' }]);
    expect(data.queueStats).toBeUndefined();
  });
});
