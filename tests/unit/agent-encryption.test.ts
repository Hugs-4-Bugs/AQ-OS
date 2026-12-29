// ═══════════════════════════════════════════════════════════════════
// UserAIProvider + Agent + Encryption tests
//
// Covers:
//   - Encryption service roundtrip (encrypt → decrypt → match)
//   - UserAIProvider resolution order (user → platform → error)
//   - Agent service CRUD + per-tool permission checks
//   - Agent runtime bounded loop (mocked AI brain)
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';

// ── Mock Prisma ──────────────────────────────────────────────────────

const mockRecordAuditEvent = vi.hoisted(() => vi.fn().mockResolvedValue({
  id: 'audit-event-1',
  sequence: 1,
  eventHash: 'test-hash',
}));
const mockExecuteAICompletion = vi.hoisted(() => vi.fn());

const mockDb = {
  userSettings: {
    findUnique: vi.fn().mockResolvedValue({
      aiExecutionMode: 'managed',
      aiByokDefaultProvider: null,
      aiByokDefaultModel: null,
    }),
  },
  userAIProvider: {
    upsert: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback(mockDb)),
  agent: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  agentRun: {
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  agentMemory: {
    findMany: vi.fn(),
    create: vi.fn(),
  },
  agentApproval: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    findMany: vi.fn(),
  },
};

vi.mock('@/lib/db', () => ({ db: mockDb }));

vi.mock('@/lib/security/audit-chain', () => ({
  recordAuditEvent: mockRecordAuditEvent,
}));

// Mock the AI provider (so agent runtime doesn't make real API calls)
vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));

// Mock the agent-tools registry (to avoid loading the real registry)
vi.mock('@/lib/ai/agent-tools', () => ({
  invokeTool: vi.fn(),
  listTools: vi.fn(() => []),
  getTool: vi.fn(),
  registerTool: vi.fn(),
}));

// ── Tests ─────────────────────────────────────────────────────────────

describe('Encryption Service', () => {
  it('encryptCredential + decryptCredential roundtrip preserves plaintext', async () => {
    const { encryptCredential, decryptCredential } = await import('@/lib/crypto/encryption');
    const plaintext = 'sk-test-1234567890abcdef';
    const encrypted = encryptCredential(plaintext);
    expect(encrypted).toMatch(/^v1:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    const decrypted = decryptCredential(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  it('different encryptions of the same plaintext produce different ciphertexts (random IV)', async () => {
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const plaintext = 'sk-test-key-12345';
    const e1 = encryptCredential(plaintext);
    const e2 = encryptCredential(plaintext);
    expect(e1).not.toBe(e2); // different IVs → different ciphertexts
  });

  it('decryptCredential throws on tampered payload (wrong auth tag)', async () => {
    const { encryptCredential, decryptCredential } = await import('@/lib/crypto/encryption');
    const encrypted = encryptCredential('sk-test-12345');
    // Tamper with the auth tag (flip a hex char)
    const parts = encrypted.split(':');
    const tamperedTag = parts[2].slice(0, -2) + (parts[2].slice(-2) === '00' ? '11' : '00');
    const tampered = `${parts[0]}:${parts[1]}:${tamperedTag}:${parts[3]}`;
    expect(() => decryptCredential(tampered)).toThrow();
  });

  it('maskCredential never exposes more than first 4 + last 4 chars', async () => {
    const { maskCredential } = await import('@/lib/crypto/encryption');
    const masked = maskCredential('sk-proj-abcdefgX4f2');
    expect(masked).toBe('sk-p***X4f2');
    expect(masked).not.toContain('abcdefg');
  });

  it('canDecrypt returns true for valid payload, false for invalid', async () => {
    const { encryptCredential, canDecrypt } = await import('@/lib/crypto/encryption');
    const valid = encryptCredential('sk-test');
    expect(canDecrypt(valid)).toBe(true);
    expect(canDecrypt('not-a-valid-payload')).toBe(false);
  });
});

describe('UserAIProvider resolution order', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.userSettings.findUnique.mockResolvedValue({
      aiExecutionMode: 'managed',
      aiByokDefaultProvider: null,
      aiByokDefaultModel: null,
    });
    // Reset env
    vi.resetModules();
  });

  it('returns user-connected credential when present + active', async () => {
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const userKey = 'sk-user-key-12345';
    const encrypted = encryptCredential(userKey);
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      userId: 'user-1',
      provider: 'openai',
      encryptedCredential: encrypted,
      status: 'active',
    });

    const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
    const result = await resolveProviderApiKey('user-1', 'openai');
    expect(result.apiKey).toBe(userKey);
    expect(result.source).toBe('user');
  });

  it('rejects user-supplied Z-AI credentials because Z-AI is a platform SDK gateway', async () => {
    const { connectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');

    await expect(connectUserAIProvider({
      userId: 'user-1',
      provider: 'z-ai',
      apiKey: 'user-supplied-zai-key',
    })).rejects.toThrow(/platform SDK gateway/i);

    expect(mockDb.userAIProvider.upsert).not.toHaveBeenCalled();
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it('stores newly connected BYOK credentials inactive until validation succeeds', async () => {
    const now = new Date();
    mockDb.userAIProvider.upsert.mockResolvedValueOnce({
      id: 'uap-pending',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-u***cret',
      modelPreferences: '{}',
      status: 'inactive',
      lastValidatedAt: null,
      lastValidationError: null,
      createdAt: now,
      updatedAt: now,
    });

    const { connectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    const connected = await connectUserAIProvider({
      userId: 'user-1',
      provider: 'openai',
      apiKey: 'sk-user-secret-123',
    });

    expect(connected.status).toBe('inactive');
    expect(connected.lastValidatedAt).toBeNull();
    expect(mockDb.userAIProvider.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ status: 'inactive', lastValidatedAt: null }),
      update: expect.objectContaining({ status: 'inactive', lastValidatedAt: null }),
    }));
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-1',
        action: 'ai_provider_credential_connected',
        details: expect.objectContaining({
          provider: 'openai',
          validationStatus: 'inactive',
        }),
      }),
      mockDb,
    );
    expect(JSON.stringify(mockRecordAuditEvent.mock.calls)).not.toContain('sk-user-secret-123');
  });

  it('audits model preference changes in the same transaction', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      userId: 'user-1',
      provider: 'openai',
    });
    mockDb.userAIProvider.update.mockResolvedValueOnce({
      id: 'uap-1',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-u***cret',
      modelPreferences: JSON.stringify({ defaultModel: 'gpt-4o-mini' }),
      status: 'active',
      lastValidatedAt: new Date(),
      lastValidationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const { updateUserAIProviderModelPreferences } = await import('@/lib/ai/user-ai-provider-service');
    await updateUserAIProviderModelPreferences({
      userId: 'user-1',
      provider: 'openai',
      modelPreferences: { defaultModel: 'gpt-4o-mini' },
    });

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-1',
        action: 'ai_provider_preferences_updated',
        resourceId: 'uap-1',
      }),
      mockDb,
    );
  });

  it('audits disconnects in the same transaction without recording credential material', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      credentialHint: 'sk-u***cret',
    });
    mockDb.userAIProvider.deleteMany.mockResolvedValueOnce({ count: 1 });

    const { disconnectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    await expect(disconnectUserAIProvider({
      userId: 'user-1',
      provider: 'openai',
    })).resolves.toEqual({ disconnected: true });

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-1',
        action: 'ai_provider_credential_disconnected',
        resourceId: 'uap-1',
        details: expect.objectContaining({ provider: 'openai', credentialHint: 'sk-u***cret' }),
      }),
      mockDb,
    );
  });

  it('audits successful provider validation and activation in the same transaction', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      status: 'inactive',
      encryptedCredential: 'cipher-v1',
    });
    mockDb.userAIProvider.updateMany.mockResolvedValueOnce({ count: 1 });

    const { markProviderValidated } = await import('@/lib/ai/user-ai-provider-service');
    await markProviderValidated({
      userId: 'user-1',
      provider: 'openai',
      credentialVersion: createHash('sha256').update('cipher-v1').digest('hex'),
    });

    expect(mockDb.userAIProvider.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        userId: 'user-1',
        provider: 'openai',
        encryptedCredential: 'cipher-v1',
      }),
      data: expect.objectContaining({ status: 'active', lastValidatedAt: expect.any(Date) }),
    }));
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-1',
        action: 'ai_provider_credential_validated',
        resourceId: 'uap-1',
        details: expect.objectContaining({
          provider: 'openai',
          previousStatus: 'inactive',
          status: 'active',
        }),
      }),
      mockDb,
    );
  });

  it('does not activate a credential if it was rotated while validation was in flight', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      status: 'inactive',
      encryptedCredential: 'new-cipher-v2',
    });

    const { markProviderValidated } = await import('@/lib/ai/user-ai-provider-service');
    await markProviderValidated({
      userId: 'user-1',
      provider: 'openai',
      credentialVersion: createHash('sha256').update('old-cipher-v1').digest('hex'),
    });

    expect(mockDb.userAIProvider.updateMany).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('redacts provider secrets before storing validation diagnostics', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      status: 'active',
    });
    mockDb.userAIProvider.updateMany.mockResolvedValueOnce({ count: 1 });

    const { markProviderInvalid } = await import('@/lib/ai/user-ai-provider-service');
    await markProviderInvalid({
      userId: 'user-1',
      provider: 'anthropic',
      error: '401 invalid key sk-ant-api03-supersecret123456789 Bearer another-secret-token',
    });

    const storedError = mockDb.userAIProvider.updateMany.mock.calls[0][0].data.lastValidationError;
    expect(storedError).not.toContain('sk-ant-api03-supersecret123456789');
    expect(storedError).not.toContain('another-secret-token');
    expect(storedError).toContain('[REDACTED]');
  });

  it('audits provider invalidation in the same transaction without persisting raw error details to the audit', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      status: 'active',
    });
    mockDb.userAIProvider.updateMany.mockResolvedValueOnce({ count: 1 });

    const { markProviderInvalid } = await import('@/lib/ai/user-ai-provider-service');
    await markProviderInvalid({
      userId: 'user-1',
      provider: 'openai',
      error: 'provider rejected the credential',
    });

    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'user-1',
        action: 'ai_provider_credential_invalidated',
        resourceId: 'uap-1',
        details: expect.objectContaining({ provider: 'openai', previousStatus: 'active', status: 'invalid' }),
      }),
      mockDb,
    );
  });

  it('does not invalidate a newer BYOK credential after a stale provider failure', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-1',
      status: 'active',
      encryptedCredential: 'new-cipher-v2',
    });

    const { markProviderInvalid } = await import('@/lib/ai/user-ai-provider-service');
    await markProviderInvalid({
      userId: 'user-1',
      provider: 'openai',
      error: '401 unauthorized',
      credentialVersion: createHash('sha256').update('old-cipher-v1').digest('hex'),
    });

    expect(mockDb.userAIProvider.updateMany).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('does not commit a new credential when its required audit write fails', async () => {
    mockDb.userAIProvider.upsert.mockResolvedValueOnce({
      id: 'uap-pending',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-u***cret',
      modelPreferences: '{}',
      status: 'inactive',
      lastValidatedAt: null,
      lastValidationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockRecordAuditEvent.mockRejectedValueOnce(new Error('audit write failed'));

    const { connectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    await expect(connectUserAIProvider({
      userId: 'user-1',
      provider: 'openai',
      apiKey: 'sk-user-secret-123',
    })).rejects.toThrow('audit write failed');
  });

  it('falls back to platform env when user has no credential', async () => {
    process.env.OPENAI_API_KEY = 'sk-platform-key-12345';
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce(null);

    const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
    const result = await resolveProviderApiKey('user-1', 'openai');
    expect(result.apiKey).toBe('sk-platform-key-12345');
    expect(result.source).toBe('platform');

    delete process.env.OPENAI_API_KEY;
  });

  it('throws explicit error when no credential is available (no silent fallback to Z-AI)', async () => {
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce(null);
    delete process.env.OPENAI_API_KEY;

    const { resolveProviderApiKey, ExplicitProviderUnavailableError } = await import('@/lib/ai/user-ai-provider-service');
    await expect(resolveProviderApiKey('user-1', 'openai')).rejects.toThrow(ExplicitProviderUnavailableError);
  });

  it.each(['inactive', 'invalid'])(
    'does not fall back to a platform key when the saved BYOK credential is %s',
    async (status) => {
      process.env.OPENAI_API_KEY = 'sk-platform-key-12345';
      mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
        id: 'uap-unavailable',
        userId: 'user-1',
        provider: 'openai',
        encryptedCredential: 'previous-user-key-ciphertext',
        status,
      });

      const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
      await expect(resolveProviderApiKey('user-1', 'openai')).rejects.toThrow(
        new RegExp(`credential is ${status}`, 'i'),
      );
      delete process.env.OPENAI_API_KEY;
    },
  );

  it('allows explicit validation of an inactive saved BYOK key without enabling inference fallback', async () => {
    process.env.OPENAI_API_KEY = 'sk-platform-key-12345';
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const userKey = 'sk-user-key-for-validation';
    const encryptedCredential = encryptCredential(userKey);
    mockDb.userAIProvider.findUnique.mockResolvedValue({
      id: 'uap-pending',
      userId: 'user-1',
      provider: 'openai',
      encryptedCredential,
      status: 'inactive',
    });

    const {
      resolveProviderApiKey,
      resolveProviderApiKeyForValidation,
    } = await import('@/lib/ai/user-ai-provider-service');

    await expect(resolveProviderApiKeyForValidation('user-1', 'openai')).resolves.toEqual({
      apiKey: userKey,
      source: 'user',
      credentialVersion: createHash('sha256').update(encryptedCredential).digest('hex'),
    });
    await expect(resolveProviderApiKey('user-1', 'openai')).rejects.toThrow(/credential is inactive/i);
    delete process.env.OPENAI_API_KEY;
  });

  it('treats an invalid saved BYOK credential as unavailable even when a platform key exists', async () => {
    process.env.OPENAI_API_KEY = 'sk-platform-key-12345';
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-invalid',
      userId: 'user-1',
      provider: 'openai',
      encryptedCredential: 'not-a-valid-encrypted-payload',
      status: 'invalid',
    });

    const { isProviderAvailable } = await import('@/lib/ai/user-ai-provider-service');
    await expect(isProviderAvailable('user-1', 'openai')).resolves.toEqual({
      available: false,
      source: 'none',
    });
    delete process.env.OPENAI_API_KEY;
  });

  it('fails closed for an active corrupt credential even when a platform key exists', async () => {
    process.env.OPENAI_API_KEY = 'sk-platform-key-12345';
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce({
      id: 'uap-corrupt',
      userId: 'user-1',
      provider: 'openai',
      encryptedCredential: 'not-a-valid-encrypted-payload',
      status: 'active',
    });

    const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
    await expect(resolveProviderApiKey('user-1', 'openai')).rejects.toThrow(/cannot be decrypted/i);
    delete process.env.OPENAI_API_KEY;
  });

  it('resolves concurrent users to their own encrypted credentials', async () => {
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const rows: Record<string, { userId: string; provider: string; encryptedCredential: string; status: string }> = {
      'user-A': {
        userId: 'user-A', provider: 'openai',
        encryptedCredential: encryptCredential('sk-user-A-secret-123'),
        status: 'active',
      },
      'user-B': {
        userId: 'user-B', provider: 'openai',
        encryptedCredential: encryptCredential('sk-user-B-secret-456'),
        status: 'active',
      },
    };
    mockDb.userAIProvider.findUnique.mockImplementation(async (params) =>
      rows[params.where.userId_provider.userId] ?? null
    );

    const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
    const [a, b] = await Promise.all([
      resolveProviderApiKey('user-A', 'openai'),
      resolveProviderApiKey('user-B', 'openai'),
    ]);
    expect(a.apiKey).toBe('sk-user-A-secret-123');
    expect(b.apiKey).toBe('sk-user-B-secret-456');
    expect(a.source).toBe('user');
    expect(b.source).toBe('user');
  });

  it('isolates credentials per user — user A cannot read user B credentials', async () => {
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const userBKey = 'sk-user-B-key-12345';
    const encrypted = encryptCredential(userBKey);

    // When user A queries, findUnique is called with userId='user-A' —
    // the DB returns null (no row for user-A + openai). The service
    // should NOT return user B's key.
    mockDb.userAIProvider.findUnique.mockImplementationOnce(async (params) => {
      // Simulate per-user isolation: only return the row if userId matches
      if (params.where.userId_provider.userId === 'user-B') {
        return {
          id: 'uap-B', userId: 'user-B', provider: 'openai',
          encryptedCredential: encrypted, status: 'active',
        };
      }
      return null;
    });

    const { resolveProviderApiKey } = await import('@/lib/ai/user-ai-provider-service');
    // User A queries — gets null (no row for user A)
    mockDb.userAIProvider.findUnique.mockResolvedValueOnce(null);
    delete process.env.OPENAI_API_KEY;
    await expect(resolveProviderApiKey('user-A', 'openai')).rejects.toThrow();
  });
});

describe('Agent Service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('createAgent requires name + available provider', async () => {
    // Mock isProviderAvailable inside agent-service (which re-imports it)
    vi.doMock('@/lib/ai/user-ai-provider-service', () => ({
      isProviderAvailable: vi.fn().mockResolvedValue({ available: true, source: 'platform' }),
      resolveProviderApiKey: vi.fn(),
      markProviderInvalid: vi.fn(),
    }));

    mockDb.agent.create.mockResolvedValueOnce({
      id: 'agent-1', userId: 'user-1', orgId: null,
      name: 'Test Agent', description: null,
      provider: 'openai', model: 'gpt-4o',
      toolPermissions: '{}', schedule: '{"type":"none"}', triggers: '[]',
      approvalPolicy: 'approval_required', retryPolicy: '{"maxRetries":2,"backoffMs":1000}',
      memoryConfig: '{"windowSize":20,"maxTokens":4000}',
      status: 'draft', maxIterations: 25, timeoutMs: 300000,
      totalRuns: 0, totalTokensUsed: 0,
      lastRunAt: null, lastError: null,
      createdAt: new Date(), updatedAt: new Date(),
    });

    const { createAgent } = await import('@/lib/ai/agent-service');
    const agent = await createAgent('user-1', null, {
      name: 'Test Agent',
      provider: 'openai',
      model: 'gpt-4o',
    });
    expect(agent.name).toBe('Test Agent');
    expect(mockDb.agent.create).toHaveBeenCalled();
  });

  it('getAgent enforces ownership — returns null for other-user agent', async () => {
    mockDb.agent.findFirst.mockResolvedValueOnce(null);
    const { getAgent } = await import('@/lib/ai/agent-service');
    const result = await getAgent('user-A', 'agent-belonging-to-B');
    expect(result).toBeNull();
    expect(mockDb.agent.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'agent-belonging-to-B', userId: 'user-A' }),
    }));
  });

  it('isToolAllowed returns true for configured tool, false for disabled', async () => {
    const { isToolAllowed, getToolPermission } = await import('@/lib/ai/agent-service');
    const agent = {
      toolPermissions: {
        'email.read': 'read',
        'email.send': 'send_with_approval',
        'lead.update': 'disabled',
      },
    } as never;
    expect(isToolAllowed(agent, 'email.read')).toBe(true);
    expect(isToolAllowed(agent, 'email.send')).toBe(true);
    expect(isToolAllowed(agent, 'lead.update')).toBe(false);
    expect(isToolAllowed(agent, 'not.configured.tool')).toBe(false);
    expect(getToolPermission(agent, 'email.send')).toBe('send_with_approval');
  });
});


describe('Agent runtime account-level provider inheritance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.doUnmock('@/lib/ai/user-ai-provider-service');

    mockDb.userSettings.findUnique.mockResolvedValue({
      aiExecutionMode: 'managed',
      aiByokDefaultProvider: null,
      aiByokDefaultModel: null,
    });
    mockDb.userAIProvider.findUnique.mockResolvedValue(null);
    mockDb.agent.findFirst.mockResolvedValue(null);
    mockDb.agentRun.create.mockResolvedValue({ id: 'agent-run-1' });
    mockDb.agentRun.update.mockResolvedValue({});
    mockDb.agent.update.mockResolvedValue({});
    mockDb.agentMemory.findMany.mockResolvedValue([]);
    mockDb.agentMemory.create.mockImplementation(async ({ data }) => ({
      id: 'agent-memory-1',
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    mockExecuteAICompletion.mockResolvedValue({
      success: true,
      content: 'FINAL_ANSWER: execution complete',
      provider: 'openai',
      model: 'gpt-4o-mini',
      tokensUsed: 12,
      latencyMs: 5,
      retries: 0,
    });
  });

  function systemAgent(overrides: Record<string, unknown> = {}) {
    return {
      id: 'system-agent-1',
      userId: 'user-1',
      orgId: null,
      name: 'Research Agent',
      description: 'Researches an assigned lead',
      objective: 'Research thoroughly',
      classification: 'system',
      systemKey: 'RESEARCH',
      provider: 'z-ai',
      model: 'glm-4.6',
      modelStrategy: JSON.stringify({ strategy: 'single' }),
      memoryScopes: JSON.stringify(['agent']),
      executionState: 'idle',
      toolPermissions: '{}',
      memoryConfig: JSON.stringify({ windowSize: 20, maxTokens: 4000 }),
      retryPolicy: JSON.stringify({ maxRetries: 0, backoffMs: 1000 }),
      maxIterations: 1,
      timeoutMs: 30000,
      status: 'active',
      ...overrides,
    };
  }

  it('routes a seeded single-brain system agent through the user BYOK default', async () => {
    const { encryptCredential } = await import('@/lib/crypto/encryption');
    const personalKey = 'personal-openai-key-for-agent-runtime-test';

    mockDb.agent.findFirst.mockResolvedValueOnce(systemAgent());
    mockDb.userSettings.findUnique.mockResolvedValue({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'openai',
      aiByokDefaultModel: 'gpt-4o-mini',
    });
    mockDb.userAIProvider.findUnique.mockImplementation(async (args: {
      where: { userId_provider: { userId: string; provider: string } };
    }) => {
      const lookup = args.where.userId_provider;
      if (lookup.userId !== 'user-1' || lookup.provider !== 'openai') return null;
      return {
        status: 'active',
        encryptedCredential: encryptCredential(personalKey),
        modelPreferences: JSON.stringify({ defaultModel: 'gpt-4o-mini' }),
      };
    });

    const { runAgent } = await import('@/lib/ai/agent-runtime');
    const result = await runAgent({
      agentId: 'system-agent-1',
      userId: 'user-1',
      triggerSource: 'manual',
    });

    expect(mockDb.userAIProvider.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_provider: { userId: 'user-1', provider: 'openai' } },
    }));
    expect(result.status, result.error || 'Agent runtime failed without an error message').toBe('completed');
    expect(result.finalAnswer).toBe('execution complete');
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          provider: 'openai',
          model: 'gpt-4o-mini',
        }),
      }),
      'user-1',
      expect.stringContaining('agent:system-agent-1:run:agent-run-1'),
      { credential: personalKey },
    );
  });

  it('preserves an explicit custom-agent Z-AI choice instead of overriding it with the account default', async () => {
    mockDb.agent.findFirst.mockResolvedValueOnce(systemAgent({
      id: 'custom-agent-1',
      classification: 'custom',
      systemKey: null,
    }));
    mockDb.userSettings.findUnique.mockResolvedValue({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'openai',
      aiByokDefaultModel: 'gpt-4o-mini',
    });

    const { runAgent } = await import('@/lib/ai/agent-runtime');
    const result = await runAgent({
      agentId: 'custom-agent-1',
      userId: 'user-1',
      triggerSource: 'manual',
    });

    expect(result.status).toBe('completed');
    expect(mockDb.userSettings.findUnique).not.toHaveBeenCalled();
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          provider: 'z-ai',
          model: 'glm-4.6',
        }),
      }),
      'user-1',
      expect.stringContaining('agent:custom-agent-1:run:agent-run-1'),
      undefined,
    );
  });
});
