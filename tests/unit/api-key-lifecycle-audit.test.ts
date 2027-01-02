import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgMemberFindFirst: vi.fn(),
  apiKeyCount: vi.fn(),
  apiKeyFindFirst: vi.fn(),
  apiKeyCreate: vi.fn(),
  apiKeyUpdateMany: vi.fn(),
  apiKeyDeleteMany: vi.fn(),
  auditFindFirst: vi.fn(),
  auditCreate: vi.fn(),
  transaction: vi.fn(),
}));

const tx = {
  apiKey: {
    create: state.apiKeyCreate,
    findFirst: state.apiKeyFindFirst,
    updateMany: state.apiKeyUpdateMany,
    deleteMany: state.apiKeyDeleteMany,
  },
  auditLog: {
    findFirst: state.auditFindFirst,
    create: state.auditCreate,
  },
};

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: state.userFindUnique },
    orgMember: { findFirst: state.orgMemberFindFirst },
    apiKey: {
      count: state.apiKeyCount,
      findFirst: state.apiKeyFindFirst,
      create: state.apiKeyCreate,
      updateMany: state.apiKeyUpdateMany,
      deleteMany: state.apiKeyDeleteMany,
    },
    $transaction: state.transaction,
  },
}));

vi.mock('@/lib/notification-service', () => ({
  createNotificationOnce: vi.fn().mockResolvedValue(undefined),
}));

import { createApiKey, revokeApiKey } from '@/lib/api-key-service';

describe('API key lifecycle audit and workspace scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.userFindUnique.mockResolvedValue({
      orgId: 'workspace-a',
      isActive: true,
      plan: 'pro',
      subscriptions: [{ plan: 'pro' }],
    });
    state.orgMemberFindFirst.mockResolvedValue(null);
    state.apiKeyCount.mockResolvedValue(0);
    state.apiKeyCreate.mockResolvedValue({
      id: 'api-key-a',
      name: 'Integration',
      keyPrefix: 'aq_test_abc',
      environment: 'test',
      status: 'active',
      expiresAt: null,
      createdAt: new Date(),
    });
    state.apiKeyFindFirst.mockResolvedValue({
      id: 'api-key-a',
      userId: 'user-a',
      name: 'Integration',
      keyPrefix: 'aq_test_abc',
      environment: 'test',
      status: 'active',
    });
    state.apiKeyUpdateMany.mockResolvedValue({ count: 1 });
    state.auditFindFirst.mockResolvedValue(null);
    state.auditCreate.mockResolvedValue({ id: 'audit-a' });
    state.transaction.mockImplementation(async (callback: (client: typeof tx) => unknown) => callback(tx));
  });

  it('rejects a workspace-bound key when the owner has no active membership', async () => {
    await expect(createApiKey({
      userId: 'user-a',
      orgId: 'workspace-a',
      name: 'Integration',
      environment: 'test',
      scopes: ['leads.read'],
    })).rejects.toThrow('WORKSPACE_MEMBERSHIP_REQUIRED');

    expect(state.transaction).not.toHaveBeenCalled();
  });

  it('writes API key creation and its audit record in one transaction', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-a' });

    const created = await createApiKey({
      userId: 'user-a',
      orgId: 'workspace-a',
      name: 'Integration',
      environment: 'test',
      scopes: ['leads.read'],
    });

    expect(created.id).toBe('api-key-a');
    const auditData = state.auditCreate.mock.calls[0][0].data;
    expect(auditData).toEqual(expect.objectContaining({
      userId: 'user-a',
      action: 'api_key_created',
      resourceId: 'api-key-a',
    }));
    expect(JSON.parse(auditData.details)).toEqual(expect.objectContaining({
      name: 'Integration',
      orgId: 'workspace-a',
    }));
    expect(JSON.stringify(auditData)).not.toContain(created.rawKey);
  });

  it('propagates audit failure so an API key revocation transaction cannot commit alone', async () => {
    state.auditCreate.mockRejectedValue(new Error('audit insert failed'));

    await expect(revokeApiKey('user-a', 'api-key-a')).rejects.toThrow('audit insert failed');
    expect(state.apiKeyUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'api-key-a', userId: 'user-a', status: 'active' },
    }));
  });
});
