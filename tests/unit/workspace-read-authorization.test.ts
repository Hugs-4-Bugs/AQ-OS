import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { dbMock, withAuthMock, getAuthUserMock } = vi.hoisted(() => ({
  withAuthMock: vi.fn(),
  getAuthUserMock: vi.fn(),
  dbMock: {
    orgMember: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    orgInvitation: {
      findMany: vi.fn(),
    },
    organization: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('@/lib/auth-middleware', () => ({ withAuth: withAuthMock }));
vi.mock('@/lib/auth', () => ({ getAuthUser: getAuthUserMock }));
vi.mock('@/lib/db', () => ({ db: dbMock }));

import { GET as getTeam } from '@/app/api/team/route';
import { GET as getOrganization } from '@/app/api/settings/org/route';

const AUTH_USER = {
  id: 'workspace-reader',
  orgId: 'workspace-1',
  email: 'reader@example.test',
  role: 'member',
  plan: 'free',
};

function request(path: string) {
  return new NextRequest(`http://localhost${path}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  withAuthMock.mockImplementation(
    async (_request: unknown, handler: (user: typeof AUTH_USER) => Promise<unknown>) =>
      handler(AUTH_USER),
  );
  getAuthUserMock.mockResolvedValue(AUTH_USER);
});

describe('workspace read authorization', () => {
  it('denies GET /api/team when the token has an orgId but active membership is absent', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue(null);

    const response = await getTeam(request('/api/team'));

    expect(response.status).toBe(403);
    expect(dbMock.orgMember.findFirst).toHaveBeenCalledWith({
      where: { orgId: AUTH_USER.orgId, userId: AUTH_USER.id, status: 'active' },
      select: { id: true },
    });
    expect(dbMock.orgMember.findMany).not.toHaveBeenCalled();
    expect(dbMock.orgInvitation.findMany).not.toHaveBeenCalled();
  });

  it('allows GET /api/team for an active workspace member', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    dbMock.orgMember.findMany.mockResolvedValue([]);
    dbMock.orgInvitation.findMany.mockResolvedValue([]);

    const response = await getTeam(request('/api/team'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ members: [], invitations: [] });
  });

  it('denies GET /api/settings/org when the token has an orgId but active membership is absent', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue(null);

    const response = await getOrganization(request('/api/settings/org'));

    expect(response.status).toBe(403);
    expect(dbMock.organization.findUnique).not.toHaveBeenCalled();
  });

  it('allows GET /api/settings/org for an active workspace member', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue({ id: 'membership-1' });
    dbMock.organization.findUnique.mockResolvedValue({
      id: AUTH_USER.orgId,
      name: 'Workspace One',
      logo: null,
      customDomain: null,
      branding: null,
      ownerId: 'workspace-owner',
      members: [],
      createdAt: new Date('2026-12-10T00:00:00.000Z'),
    });

    const response = await getOrganization(request('/api/settings/org'));

    expect(response.status).toBe(200);
    expect((await response.json()).organization.id).toBe(AUTH_USER.orgId);
  });
});
