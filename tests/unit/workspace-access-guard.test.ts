import { describe, expect, it, vi } from 'vitest';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';

describe('assertActiveWorkspaceAdmin', () => {
  it.each(['owner', 'admin'])('accepts an active %s membership', async (role) => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'membership-1', role });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const client = { orgMember: { findFirst, updateMany } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .resolves.toEqual({ role });

    expect(findFirst).toHaveBeenCalledWith({
      where: { orgId: 'org-1', userId: 'user-1', status: 'active' },
      select: { id: true, role: true },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'membership-1', orgId: 'org-1', userId: 'user-1', status: 'active', role: { in: ['owner', 'admin'] } },
      data: { role },
    });
  });

  it.each(['member', 'viewer'])('rejects an active %s membership', async (role) => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'membership-1', role });
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const client = { orgMember: { findFirst, updateMany } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
  });

  it('queries only active memberships, excluding suspended and deactivated actors', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn();
    const client = { orgMember: { findFirst, updateMany } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');

    expect(findFirst).toHaveBeenCalledWith({
      where: { orgId: 'org-1', userId: 'user-1', status: 'active' },
      select: { id: true, role: true },
    });
  });

  it('rejects a missing membership', async () => {
    const client = { orgMember: { findFirst: vi.fn().mockResolvedValue(null), updateMany: vi.fn() } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
  });
});


describe('assertActiveWorkspaceAdmin concurrency guard', () => {
  it('rejects when the membership is demoted or deactivated before the lock is acquired', async () => {
    const client = {
      orgMember: {
        findFirst: vi.fn().mockResolvedValue({ id: 'membership-1', role: 'admin' }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
    expect(client.orgMember.updateMany).toHaveBeenCalledOnce();
  });
});
