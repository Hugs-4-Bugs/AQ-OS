import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { dbMock, authMock } = vi.hoisted(() => ({
  dbMock: {
    orgMember: { findFirst: vi.fn(), create: vi.fn() },
    organization: { create: vi.fn() },
    user: { updateMany: vi.fn() },
    auditLog: { findFirst: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
  authMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({
  getAuthUser: authMock,
  logAuthEvent: vi.fn(),
  getClientIp: vi.fn(() => '127.0.0.1'),
  getUserAgent: vi.fn(() => 'organization-creation-test'),
}));

import { POST } from '@/app/api/settings/org/route';

const creator = {
  id: 'creator-user',
  email: 'creator@example.test',
  name: 'Creator',
  role: 'member',
  plan: 'free',
  orgId: null,
};

function request(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/settings/org', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('workspace organization creation API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue(creator);
    dbMock.orgMember.findFirst.mockResolvedValue(null);
    dbMock.organization.create.mockResolvedValue({
      id: 'new-workspace',
      name: 'New Workspace',
      logo: null,
      ownerId: creator.id,
      createdAt: new Date('2026-12-14T00:00:00.000Z'),
    });
    dbMock.orgMember.create.mockResolvedValue({});
    dbMock.user.updateMany.mockResolvedValue({ count: 1 });
    dbMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({
        orgMember: dbMock.orgMember,
        organization: dbMock.organization,
        user: dbMock.user,
        auditLog: dbMock.auditLog,
      }),
    );
    dbMock.auditLog.findFirst.mockResolvedValue(null);
    dbMock.auditLog.create.mockResolvedValue({ id: 'audit-event-1' });
  });

  it('always assigns ownership to the authenticated creator, ignoring a body-supplied ownerId', async () => {
    const response = await POST(request({
      name: 'New Workspace',
      ownerId: 'victim-user',
      logo: 'https://example.test/logo.png',
    }));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.organization.ownerId).toBe(creator.id);
    expect(dbMock.organization.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ ownerId: creator.id }),
    }));
    expect(dbMock.orgMember.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: creator.id, role: 'owner' }),
    }));
    expect(dbMock.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: creator.id, orgId: null },
      data: { orgId: 'new-workspace' },
    }));
    expect(dbMock.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: creator.id,
        action: 'org_created',
        resourceId: 'new-workspace',
      }),
    }));
  });

  it('rejects a creator who already has an active or suspended membership inside the transaction', async () => {
    dbMock.orgMember.findFirst.mockResolvedValue({ id: 'existing-membership' });

    const response = await POST(request({ name: 'Duplicate Workspace' }));

    expect(response.status).toBe(409);
    expect(dbMock.organization.create).not.toHaveBeenCalled();
    expect(dbMock.orgMember.create).not.toHaveBeenCalled();
    expect(dbMock.user.updateMany).not.toHaveBeenCalled();
    expect(dbMock.auditLog.create).not.toHaveBeenCalled();
  });

  it('returns a conflict and does not emit a creation audit event when the conditional workspace claim loses a race', async () => {
    dbMock.user.updateMany.mockResolvedValue({ count: 0 });
    dbMock.$transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
      try {
        return await callback({
          orgMember: dbMock.orgMember,
          organization: dbMock.organization,
          user: dbMock.user,
        });
      } catch (error) {
        throw error;
      }
    });

    const response = await POST(request({ name: 'Racing Workspace' }));

    expect(response.status).toBe(409);
    expect(dbMock.user.updateMany).toHaveBeenCalled();
    expect(dbMock.auditLog.create).not.toHaveBeenCalled();
  });

  it('rejects an already-associated authenticated account before creating a workspace', async () => {
    authMock.mockResolvedValue({ ...creator, orgId: 'existing-workspace' });

    const response = await POST(request({ name: 'Another Workspace' }));

    expect(response.status).toBe(409);
    expect(dbMock.$transaction).not.toHaveBeenCalled();
    expect(dbMock.organization.create).not.toHaveBeenCalled();
  });

  it('rejects a missing organization name', async () => {
    const response = await POST(request({ ownerId: 'victim-user' }));
    expect(response.status).toBe(400);
    expect(dbMock.$transaction).not.toHaveBeenCalled();
  });
});
