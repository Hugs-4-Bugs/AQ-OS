import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { dbMock, withAuthMock } = vi.hoisted(() => ({
  withAuthMock: vi.fn(),
  dbMock: {
    orgMember: { findFirst: vi.fn(), findMany: vi.fn() },
    lead: { count: vi.fn(), groupBy: vi.fn() },
    deal: { findMany: vi.fn() },
    outreachSequence: { findMany: vi.fn() },
  },
}));

vi.mock('@/lib/auth-middleware', () => ({ withAuth: withAuthMock }));
vi.mock('@/lib/db', () => ({ db: dbMock }));

import { GET as getTeamLeaderboard } from '@/app/api/dashboard/team-leaderboard/route';
import { GET as getTeamWorkload } from '@/app/api/dashboard/team-workload/route';

const USER = {
  id: 'dashboard-member',
  email: 'dashboard-member@example.test',
  name: 'Dashboard Member',
  role: 'member',
};

function request(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  withAuthMock.mockImplementation(
    async (_request: unknown, handler: (user: typeof USER) => Promise<unknown>) => handler(USER),
  );
  dbMock.orgMember.findFirst.mockResolvedValue(null);
  dbMock.orgMember.findMany.mockResolvedValue([]);
  dbMock.lead.count.mockResolvedValue(0);
  dbMock.lead.groupBy.mockResolvedValue([]);
  dbMock.deal.findMany.mockResolvedValue([]);
  dbMock.outreachSequence.findMany.mockResolvedValue([]);
});

describe('workspace dashboard active-membership scoping', () => {
  it('keeps the leaderboard in personal-only mode without an active membership', async () => {
    const response = await getTeamLeaderboard(request('/api/dashboard/team-leaderboard'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(USER.id);
    expect(dbMock.orgMember.findFirst).toHaveBeenCalledWith({
      where: { userId: USER.id, status: 'active' },
      select: { orgId: true },
    });
    expect(dbMock.orgMember.findMany).not.toHaveBeenCalled();
    expect(dbMock.lead.count.mock.calls[0][0].where).toMatchObject({ userId: USER.id, orgId: null });
    expect(dbMock.deal.findMany.mock.calls[0][0].where.lead).toEqual({ userId: USER.id, orgId: null });
  });

  it('limits leaderboard members and their lead/deal metrics to the active workspace', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue({ orgId: 'workspace-1' });
    dbMock.orgMember.findMany.mockResolvedValue([{
      userId: USER.id,
      role: 'member',
      user: { id: USER.id, name: USER.name, email: USER.email, role: 'member' },
    }]);

    const response = await getTeamLeaderboard(request('/api/dashboard/team-leaderboard'));

    expect(response.status).toBe(200);
    expect(dbMock.orgMember.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orgId: 'workspace-1', status: 'active' },
    }));
    expect(dbMock.lead.count.mock.calls[0][0].where).toMatchObject({
      userId: USER.id,
      orgId: 'workspace-1',
    });
    expect(dbMock.deal.findMany.mock.calls[0][0].where.lead).toEqual({
      userId: USER.id,
      orgId: 'workspace-1',
    });
  });

  it('does not expose team workload metrics to a user without an active membership', async () => {
    const response = await getTeamWorkload(request('/api/dashboard/team-workload'));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.members).toHaveLength(1);
    expect(body.members[0].id).toBe(USER.id);
    expect(dbMock.orgMember.findFirst).toHaveBeenCalledWith({
      where: { userId: USER.id, status: 'active' },
      select: { orgId: true },
    });
    expect(dbMock.orgMember.findMany).not.toHaveBeenCalled();
    expect(dbMock.lead.groupBy).not.toHaveBeenCalled();
    expect(dbMock.outreachSequence.findMany).not.toHaveBeenCalled();
  });

  it('filters workload members, leads and outreach sequences to the active workspace', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue({ orgId: 'workspace-1' });
    dbMock.orgMember.findMany.mockResolvedValue([{
      userId: USER.id,
      role: 'member',
      user: { id: USER.id, name: USER.name, email: USER.email },
    }]);

    const response = await getTeamWorkload(request('/api/dashboard/team-workload'));

    expect(response.status).toBe(200);
    expect(dbMock.orgMember.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { orgId: 'workspace-1', status: 'active' },
    }));
    expect(dbMock.lead.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: { in: [USER.id] }, orgId: 'workspace-1' }),
    }));
    expect(dbMock.outreachSequence.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: { in: [USER.id] }, orgId: 'workspace-1' },
    }));
  });
});
