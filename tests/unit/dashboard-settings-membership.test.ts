import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  membership: null as null | { orgId: string },
  orgFindMany: vi.fn(),
  inviteFindMany: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'suspended-user', orgId: null })),
}));

vi.mock('@/lib/db', () => ({
  db: {
    loginHistory: { findMany: vi.fn().mockResolvedValue([]) },
    userSession: { findMany: vi.fn().mockResolvedValue([]) },
    orgMember: {
      findFirst: vi.fn(async (args: { where?: { status?: string } }) =>
        args.where?.status === 'active' ? state.membership : { orgId: 'historical-workspace' }),
      findMany: state.orgFindMany,
    },
    orgInvitation: { findMany: state.inviteFindMany },
  },
}));

import { GET } from '@/app/api/dashboard/settings/route';

beforeEach(() => {
  vi.clearAllMocks();
  state.membership = null;
  state.orgFindMany.mockResolvedValue([]);
  state.inviteFindMany.mockResolvedValue([]);
});

describe('GET /api/dashboard/settings active workspace membership', () => {
  it('does not expose historical workspace members or invitations to a suspended user', async () => {
    const response = await GET(new NextRequest('http://localhost/api/dashboard/settings'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.teamMembers).toEqual([]);
    expect(body.data.pendingInvites).toEqual([]);
    expect(state.orgFindMany).not.toHaveBeenCalled();
    expect(state.inviteFindMany).not.toHaveBeenCalled();
  });

  it('scopes roster and pending invitations to the caller active workspace', async () => {
    state.membership = { orgId: 'workspace-active' };
    const response = await GET(new NextRequest('http://localhost/api/dashboard/settings'));
    expect(response.status).toBe(200);
    expect(state.orgFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orgId: 'workspace-active', status: 'active' },
    }));
    expect(state.inviteFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ orgId: 'workspace-active', invitedBy: 'suspended-user' }),
    }));
  });
});
