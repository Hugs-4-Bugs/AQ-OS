import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgMemberFindFirst: vi.fn(),
  leadCount: vi.fn(),
  leadFindMany: vi.fn(),
  leadCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: state.userFindUnique },
    orgMember: { findFirst: state.orgMemberFindFirst },
    lead: {
      count: state.leadCount,
      findMany: state.leadFindMany,
      create: state.leadCreate,
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: vi.fn(),
}));

import { exportCSV, importCSV } from '@/lib/lead-import-export-service';

describe('lead import/export workspace tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.userFindUnique.mockResolvedValue({ orgId: 'workspace-stale', isActive: true });
    state.orgMemberFindFirst.mockResolvedValue(null);
    state.leadCount.mockResolvedValue(0);
    state.leadFindMany.mockResolvedValue([]);
    state.leadCreate.mockResolvedValue({ id: 'lead-new' });
  });

  it('exports only personal leads when User.orgId is stale and membership is inactive', async () => {
    await exportCSV('user-b', {});

    expect(state.orgMemberFindFirst).toHaveBeenCalledWith({
      where: { userId: 'user-b', orgId: 'workspace-stale', status: 'active' },
      select: { orgId: true },
    });
    expect(state.leadCount).toHaveBeenCalledWith({
      where: { isActive: true, userId: 'user-b' },
    });
  });

  it('exports workspace leads only for a currently active member', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-current' });

    await exportCSV('user-b', {});

    expect(state.leadCount).toHaveBeenCalledWith({
      where: { isActive: true, orgId: 'workspace-current' },
    });
  });

  it('rejects an import targeting a workspace without active membership', async () => {
    const result = await importCSV(
      'user-b',
      'businessName,website\nExample Clinic,https://example.test',
      { orgId: 'workspace-stale' }
    );

    expect(result.success).toBe(false);
    expect(result.errors[0]?.message).toMatch(/not authorized/i);
    expect(state.leadCreate).not.toHaveBeenCalled();
  });
});
