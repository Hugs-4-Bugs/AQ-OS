import { describe, expect, it, vi } from 'vitest';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';

describe('assertActiveWorkspaceAdmin', () => {
  it.each(['owner', 'admin'])('accepts an active %s membership', async (role) => {
    const findFirst = vi.fn().mockResolvedValue({ role });
    const client = { orgMember: { findFirst } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .resolves.toEqual({ role });

    expect(findFirst).toHaveBeenCalledWith({
      where: { orgId: 'org-1', userId: 'user-1', status: 'active' },
      select: { role: true },
    });
  });

  it.each(['member', 'viewer'])('rejects an active %s membership', async (role) => {
    const findFirst = vi.fn().mockResolvedValue({ role });
    const client = { orgMember: { findFirst } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
  });

  it('queries only active memberships, excluding suspended and deactivated actors', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const client = { orgMember: { findFirst } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');

    expect(findFirst).toHaveBeenCalledWith({
      where: { orgId: 'org-1', userId: 'user-1', status: 'active' },
      select: { role: true },
    });
  });

  it('rejects a missing membership', async () => {
    const client = { orgMember: { findFirst: vi.fn().mockResolvedValue(null) } };

    await expect(assertActiveWorkspaceAdmin(client as never, 'org-1', 'user-1'))
      .rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
  });
});
