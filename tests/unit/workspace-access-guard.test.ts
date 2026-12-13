import { describe, expect, it, vi } from 'vitest';
import { assertActiveWorkspaceAdmin, assertActiveWorkspaceMember, assertWorkspaceMemberCanBeManaged } from '@/lib/workspace-access-guard';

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


describe('assertWorkspaceMemberCanBeManaged', () => {
  it('allows an ordinary member to be managed by another workspace admin', () => {
    expect(() => assertWorkspaceMemberCanBeManaged(
      { role: 'member', userId: 'target-user' },
      'actor-admin',
    )).not.toThrow();
  });

  it('protects the workspace owner even when the caller is an admin', () => {
    expect(() => assertWorkspaceMemberCanBeManaged(
      { role: 'owner', userId: 'workspace-owner' },
      'actor-admin',
    )).toThrow('WORKSPACE_OWNER_PROTECTED');
  });

  it('prevents an actor from changing or removing their own membership', () => {
    expect(() => assertWorkspaceMemberCanBeManaged(
      { role: 'admin', userId: 'actor-admin' },
      'actor-admin',
    )).toThrow('WORKSPACE_SELF_MANAGEMENT_FORBIDDEN');
  });
});


describe('assertActiveWorkspaceMember', () => {
  it('accepts a persisted active member', async () => {
    const findFirst = vi.fn().mockResolvedValue({ role: 'member' });
    const client = { orgMember: { findFirst } };
    await expect(assertActiveWorkspaceMember(client as never, 'org-1', 'user-1')).resolves.toEqual({ role: 'member' });
    expect(findFirst).toHaveBeenCalledWith({ where: { orgId: 'org-1', userId: 'user-1', status: 'active' }, select: { role: true } });
  });
  it.each(['suspended', 'deactivated', 'missing'])('rejects a %s membership', async () => {
    const client = { orgMember: { findFirst: vi.fn().mockResolvedValue(null) } };
    await expect(assertActiveWorkspaceMember(client as never, 'org-1', 'user-1')).rejects.toThrow('WORKSPACE_MEMBER_REQUIRED');
  });
});
