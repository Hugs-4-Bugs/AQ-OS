import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  findFirst: vi.fn(),
  create: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    auditLog: {
      findFirst: state.findFirst,
      create: state.create,
      findMany: state.findMany,
    },
  },
}));

import { recordAuditEvent } from '@/lib/security/audit-chain';

describe('audit chain cross-instance sequence retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-reads the chain head and retries after a database unique-sequence collision', async () => {
    state.findFirst
      .mockResolvedValueOnce({ sequence: 5, eventHash: 'hash-5' })
      .mockResolvedValueOnce({ sequence: 6, eventHash: 'hash-6' });
    state.create
      .mockRejectedValueOnce({ code: 'P2002', message: 'Unique constraint failed on AuditLog.sequence' })
      .mockResolvedValueOnce({ id: 'audit-7' });

    const result = await recordAuditEvent({
      actorId: 'user-a',
      action: 'workspace_member_updated',
      resource: 'workspace',
      resourceId: 'workspace-a',
    });

    expect(result?.id).toBe('audit-7');
    expect(result?.sequence).toBe(7);
    expect(state.findFirst).toHaveBeenCalledTimes(2);
    expect(state.create).toHaveBeenNthCalledWith(1, expect.objectContaining({
      data: expect.objectContaining({ sequence: 6, previousHash: 'hash-5' }),
    }));
    expect(state.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
      data: expect.objectContaining({ sequence: 7, previousHash: 'hash-6' }),
    }));
  });
});
