import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgMemberFindFirst: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: state.userFindUnique },
    orgMember: { findFirst: state.orgMemberFindFirst },
  },
}));

import { getActiveWorkspaceIdForUser } from '@/lib/workspace-context';

describe('getActiveWorkspaceIdForUser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.userFindUnique.mockResolvedValue({ orgId: 'workspace-a', isActive: true });
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-a' });
  });

  it('returns the workspace only when the user has an active persisted membership', async () => {
    await expect(getActiveWorkspaceIdForUser('user-a')).resolves.toBe('workspace-a');
    expect(state.orgMemberFindFirst).toHaveBeenCalledWith({
      where: { userId: 'user-a', orgId: 'workspace-a', status: 'active' },
      select: { orgId: true },
    });
  });

  it('does not trust a stale User.orgId after membership suspension', async () => {
    state.orgMemberFindFirst.mockResolvedValue(null);
    await expect(getActiveWorkspaceIdForUser('user-a')).resolves.toBeNull();
  });

  it('does not resolve workspace scope for a deactivated user', async () => {
    state.userFindUnique.mockResolvedValue({ orgId: 'workspace-a', isActive: false });
    await expect(getActiveWorkspaceIdForUser('user-a')).resolves.toBeNull();
    expect(state.orgMemberFindFirst).not.toHaveBeenCalled();
  });

  it('does not resolve workspace scope for a standalone user', async () => {
    state.userFindUnique.mockResolvedValue({ orgId: null, isActive: true });
    await expect(getActiveWorkspaceIdForUser('user-a')).resolves.toBeNull();
    expect(state.orgMemberFindFirst).not.toHaveBeenCalled();
  });
});
