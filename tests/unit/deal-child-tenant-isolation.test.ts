import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  user: { id: 'member-user', orgId: 'workspace-a' } as { id: string; orgId: string | null },
  dealFindFirst: vi.fn(),
  dealUpdateMany: vi.fn(),
  leadUpdateMany: vi.fn(),
  leadActivityCreate: vi.fn(),
  audit: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler(state.user)),
}));

vi.mock('@/lib/db', () => ({
  db: {
    deal: {
      findFirst: state.dealFindFirst,
      updateMany: state.dealUpdateMany,
    },
    lead: {
      updateMany: state.leadUpdateMany,
    },
    leadActivity: {
      create: state.leadActivityCreate,
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: state.audit,
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: state.notify,
}));

import { PATCH } from '@/app/api/deals/[id]/route';

function makeDeal(options: {
  leadUserId?: string | null;
  leadOrgId?: string | null;
  status?: string;
  leadStage?: string;
} = {}) {
  const {
    leadUserId = 'lead-owner',
    leadOrgId = 'workspace-a',
    status = 'draft',
    leadStage = 'interested',
  } = options;

  return {
    id: 'deal-1',
    leadId: 'lead-1',
    status,
    lead: {
      id: 'lead-1',
      userId: leadUserId,
      orgId: leadOrgId,
      stage: leadStage,
      businessName: 'Shared business',
      ownerName: 'Owner',
      niche: 'Consulting',
      country: 'IN',
      city: 'Bengaluru',
      email: 'owner@example.test',
      phone: null,
    },
  };
}

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/deals/deal-1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function routeParams() {
  return { params: Promise.resolve({ id: 'deal-1' }) };
}

function expectedWorkspaceScope(userId = 'member-user', orgId = 'workspace-a') {
  return {
    id: 'deal-1',
    lead: { OR: [{ userId }, { orgId }] },
  };
}

describe('PATCH /api/deals/[id] — lead-child tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { id: 'member-user', orgId: 'workspace-a' };
    state.dealFindFirst.mockResolvedValue(makeDeal());
    state.dealUpdateMany.mockResolvedValue({ count: 1 });
    state.leadUpdateMany.mockResolvedValue({ count: 1 });
    state.leadActivityCreate.mockResolvedValue({ id: 'activity-1' });
    state.audit.mockResolvedValue(undefined);
    state.notify.mockResolvedValue(undefined);
  });

  it('allows an active same-workspace member to update a deal attached to a shared lead', async () => {
    const response = await PATCH(makeRequest({ notes: 'updated by teammate' }), routeParams());

    expect(response.status).toBe(200);
    expect(state.dealFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expectedWorkspaceScope(),
    }));
    expect(state.dealUpdateMany).toHaveBeenCalledWith({
      where: expectedWorkspaceScope(),
      data: { notes: 'updated by teammate' },
    });
  });

  it('allows the lead owner to update their personal deal without an organization', async () => {
    state.user = { id: 'lead-owner', orgId: null };
    const ownDeal = makeDeal({ leadUserId: 'lead-owner', leadOrgId: null });
    state.dealFindFirst.mockResolvedValue(ownDeal);

    const response = await PATCH(makeRequest({ notes: 'owner update' }), routeParams());

    expect(response.status).toBe(200);
    expect(state.dealFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'deal-1', lead: { userId: 'lead-owner' } },
    }));
    expect(state.dealUpdateMany).toHaveBeenCalledWith({
      where: { id: 'deal-1', lead: { userId: 'lead-owner' } },
      data: { notes: 'owner update' },
    });
  });

  it('does not treat two null organization IDs as a shared workspace', async () => {
    state.user = { id: 'solo-a', orgId: null };
    state.dealFindFirst.mockResolvedValue(null);

    const response = await PATCH(makeRequest({ notes: 'must not cross accounts' }), routeParams());

    expect(response.status).toBe(404);
    expect(state.dealFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'deal-1', lead: { userId: 'solo-a' } },
    }));
    expect(state.dealUpdateMany).not.toHaveBeenCalled();
  });

  it('does not expose or update a deal owned by a different workspace', async () => {
    state.dealFindFirst.mockResolvedValue(null);

    const response = await PATCH(makeRequest({ notes: 'foreign update' }), routeParams());

    expect(response.status).toBe(404);
    expect(state.dealFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expectedWorkspaceScope(),
    }));
    expect(state.dealUpdateMany).not.toHaveBeenCalled();
  });

  it('does not mutate the deal if its parent leaves the authorized scope before the write', async () => {
    state.dealFindFirst.mockResolvedValueOnce(makeDeal());
    state.dealUpdateMany.mockResolvedValue({ count: 0 });

    const response = await PATCH(makeRequest({ notes: 'stale authorization' }), routeParams());

    expect(response.status).toBe(404);
    expect(state.dealUpdateMany).toHaveBeenCalledWith({
      where: expectedWorkspaceScope(),
      data: { notes: 'stale authorization' },
    });
    expect(state.dealFindFirst).toHaveBeenCalledTimes(1);
    expect(state.leadActivityCreate).not.toHaveBeenCalled();
    expect(state.audit).not.toHaveBeenCalled();
    expect(state.notify).not.toHaveBeenCalled();
  });

  it('keeps lead-stage side effects scoped to the same authorized parent lead', async () => {
    state.dealFindFirst
      .mockResolvedValueOnce(makeDeal({ status: 'draft' }))
      .mockResolvedValueOnce(makeDeal({ status: 'accepted' }));

    const response = await PATCH(makeRequest({ status: 'accepted' }), routeParams());

    expect(response.status).toBe(200);
    expect(state.leadUpdateMany).toHaveBeenCalledWith({
      where: {
        id: 'lead-1',
        OR: [{ userId: 'member-user' }, { orgId: 'workspace-a' }],
      },
      data: expect.objectContaining({ stage: 'closed_won' }),
    });
    expect(state.leadActivityCreate).toHaveBeenCalledTimes(1);
    expect(state.audit).toHaveBeenCalledTimes(1);
    expect(state.notify).toHaveBeenCalledTimes(1);
  });
});
