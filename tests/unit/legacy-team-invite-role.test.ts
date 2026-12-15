import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { dbMock, getAuthUserMock } = vi.hoisted(() => ({
  getAuthUserMock: vi.fn(),
  dbMock: {
    orgMember: { findFirst: vi.fn() },
    orgInvitation: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    user: { findUnique: vi.fn() },
    organization: { findUnique: vi.fn(), updateMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('@/lib/auth', () => ({ getAuthUser: getAuthUserMock }));
vi.mock('@/lib/db', () => ({ db: dbMock }));

import { POST } from '@/app/api/settings/team/invite/route';

describe('legacy team invitation role validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAuthUserMock.mockResolvedValue({
      id: 'workspace-admin',
      email: 'admin@example.test',
      orgId: 'workspace-1',
      role: 'admin',
      plan: 'pro',
    });
  });

  it('rejects owner invitations before any membership or seat mutation', async () => {
    const request = new NextRequest('http://localhost/api/settings/team/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new-owner@example.test', role: 'owner' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Valid role is required (admin, member, viewer)',
    });
    expect(dbMock.orgMember.findFirst).not.toHaveBeenCalled();
    expect(dbMock.$transaction).not.toHaveBeenCalled();
  });

  it('rejects malformed invitation email addresses', async () => {
    const request = new NextRequest('http://localhost/api/settings/team/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', role: 'member' }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(dbMock.$transaction).not.toHaveBeenCalled();
  });
});
