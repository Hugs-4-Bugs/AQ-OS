import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockFindUnique = vi.hoisted(() => vi.fn());
const mockMarkProviderValidated = vi.hoisted(() => vi.fn());
const mockResolveProviderApiKeyForValidation = vi.hoisted(() => vi.fn());
const mockMarkProviderInvalid = vi.hoisted(() => vi.fn());
const mockDiscoverModels = vi.hoisted(() => vi.fn());
const mockExecuteAICompletion = vi.hoisted(() => vi.fn());
const mockGatewayStatus = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-1' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    userAIProvider: {
      findUnique: mockFindUnique,
    },
  },
}));

vi.mock('@/lib/ai/user-ai-provider-service', () => ({
  resolveProviderApiKeyForValidation: mockResolveProviderApiKeyForValidation,
  markProviderValidated: mockMarkProviderValidated,
  markProviderInvalid: mockMarkProviderInvalid,
}));

vi.mock('@/lib/ai/model-discovery', () => ({
  discoverModelsForProvider: mockDiscoverModels,
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));

vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: mockGatewayStatus,
}));

vi.mock('@/lib/ai/model-catalog', () => ({
  providerSupportsLiveDiscovery: (provider: string) =>
    ['openai', 'gemini', 'deepseek', 'openrouter'].includes(provider),
  getProviderCatalog: vi.fn(),
}));

import { POST } from '@/app/api/integrations/ai-providers/validate/route';

function request(provider: string) {
  return new NextRequest('http://localhost/api/integrations/ai-providers/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider }),
  });
}

const catalogModel = {
  modelId: 'claude-sonnet-4-20250514',
  displayName: 'Claude Sonnet 4',
  source: 'catalog' as const,
  contextLength: 200000,
  supportsVision: true,
  supportsTools: true,
  supportsStructuredOutput: true,
  supportsReasoning: true,
  inputModalities: ['text', 'image'],
  outputModalities: ['text'],
  availability: 'available',
  lastVerifiedAt: new Date(),
};

describe('POST /api/integrations/ai-providers/validate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindUnique.mockResolvedValue({ modelPreferences: JSON.stringify({ defaultModel: 'claude-sonnet-4-20250514' }) });
    mockMarkProviderValidated.mockResolvedValue(undefined);
    mockResolveProviderApiKeyForValidation.mockResolvedValue({ apiKey: 'user-provider-secret', source: 'user', credentialVersion: 'byok-version-1' });
    mockMarkProviderInvalid.mockResolvedValue(undefined);
    mockDiscoverModels.mockResolvedValue({
      provider: 'anthropic',
      source: 'catalog',
      models: [catalogModel],
      message: 'catalog cached',
      exercisedCredential: false,
    });
    mockExecuteAICompletion.mockResolvedValue({
      success: true, content: 'OK', provider: 'anthropic',
      model: 'claude-sonnet-4-20250514', tokensUsed: 2, latencyMs: 5, retries: 0,
    });
    mockGatewayStatus.mockReturnValue({
      resolved: true, path: '/mock/.z-ai-config',
      hasBaseUrl: true, hasApiKey: true, hasToken: true, reason: null,
    });
  });

  it('does a real minimal completion for catalog-only providers before marking valid', async () => {
    const response = await POST(request('anthropic'));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.valid).toBe(true);
    expect(data.exercisedCredential).toBe(true);
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        config: expect.objectContaining({ provider: 'anthropic', model: 'claude-sonnet-4-20250514', retries: 0 }),
      }),
      'user-1',
      'provider_validation',
      { credential: 'user-provider-secret' },
    );
    expect(mockMarkProviderValidated).toHaveBeenCalledWith({ userId: 'user-1', provider: 'anthropic', credentialVersion: 'byok-version-1' });
  });

  it('can explicitly validate a newly connected inactive BYOK credential', async () => {
    const response = await POST(request('anthropic'));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.valid).toBe(true);
    expect(data.source).toBe('user');
    expect(mockResolveProviderApiKeyForValidation).toHaveBeenCalledWith('user-1', 'anthropic');
    expect(mockDiscoverModels).toHaveBeenCalledWith({
      userId: 'user-1',
      provider: 'anthropic',
      validateSavedCredential: true,
    });
    expect(mockMarkProviderValidated).toHaveBeenCalledWith({
      userId: 'user-1',
      provider: 'anthropic',
      credentialVersion: 'byok-version-1',
    });
  });

  it('redacts credentials echoed by model discovery errors in the validation response', async () => {
    const leaked = ['sk-proj', '012345678901234567890123456789'].join('-');
    mockDiscoverModels.mockResolvedValueOnce({
      provider: 'openai',
      source: 'live',
      models: [],
      message: 'Live discovery failed',
      error: `HTTP 401 invalid API key token=${leaked}`,
      exercisedCredential: true,
    });

    const response = await POST(request('openai'));
    const data = await response.json();

    expect(data.valid).toBe(false);
    expect(data.failureCategory).toBe('credential_rejected');
    expect(data.error).not.toContain(leaked);
    expect(data.error).toContain('[REDACTED]');
    expect(mockMarkProviderInvalid).toHaveBeenCalledWith({
      userId: 'user-1',
      provider: 'openai',
      error: `HTTP 401 invalid API key token=${leaked}`,
      credentialVersion: 'byok-version-1',
    });
  });

  it('uses the configured Z-AI SDK gateway instead of requiring ZAI_API_KEY', async () => {
    mockDiscoverModels.mockResolvedValue({
      provider: 'z-ai', source: 'catalog', models: [catalogModel],
      message: 'catalog cached', exercisedCredential: false,
    });

    const response = await POST(request('z-ai'));
    const data = await response.json();

    expect(data.valid).toBe(true);
    expect(data.source).toBe('platform');
    expect(mockResolveProviderApiKeyForValidation).not.toHaveBeenCalled();
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ provider: 'z-ai', model: 'glm-4.6' }) }),
      'user-1',
      'provider_validation',
      undefined,
    );
  });

  it('does not mark a local endpoint invalid when its model ID has not been configured', async () => {
    mockFindUnique.mockResolvedValue({ modelPreferences: '{}' });
    mockDiscoverModels.mockResolvedValue({
      provider: 'local', source: 'catalog', models: [catalogModel],
      message: 'catalog cached', exercisedCredential: false,
    });

    const response = await POST(request('local'));
    const data = await response.json();

    expect(data.valid).toBe(false);
    expect(data.exercisedCredential).toBe(false);
    expect(data.error).toMatch(/AI_LOCAL_MODEL|model preference/i);
    expect(mockExecuteAICompletion).not.toHaveBeenCalled();
    expect(mockMarkProviderInvalid).not.toHaveBeenCalled();
  });

  it.each(['openai', 'anthropic', 'gemini', 'deepseek', 'openrouter', 'local'])(
    'fails closed at the validation API when %s has no user or platform credential',
    async (provider) => {
      mockResolveProviderApiKeyForValidation.mockRejectedValueOnce(
        new Error(`${provider.toUpperCase()} credential is not configured`)
      );

      const response = await POST(request(provider));
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toMatchObject({
        provider,
        valid: false,
        source: 'none',
        failureCategory: 'credential_unavailable',
      });
      expect(mockDiscoverModels).not.toHaveBeenCalled();
      expect(mockExecuteAICompletion).not.toHaveBeenCalled();
      expect(mockMarkProviderValidated).not.toHaveBeenCalled();
      expect(mockMarkProviderInvalid).not.toHaveBeenCalled();
    }
  );

  it('fails closed for Z-AI when the SDK gateway token is not configured', async () => {
    mockGatewayStatus.mockReturnValue({
      resolved: true, path: '/mock/.z-ai-config',
      hasBaseUrl: true, hasApiKey: true, hasToken: false,
      reason: 'missing token',
    });

    const response = await POST(request('z-ai'));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      provider: 'z-ai',
      valid: false,
      source: 'none',
      failureCategory: 'credential_unavailable',
    });
    expect(mockDiscoverModels).not.toHaveBeenCalled();
    expect(mockExecuteAICompletion).not.toHaveBeenCalled();
    expect(mockMarkProviderValidated).not.toHaveBeenCalled();
  });

  it('fails closed when no credential is configured', async () => {
    mockResolveProviderApiKeyForValidation.mockRejectedValue(new Error('OPENAI_API_KEY is not set'));
    const response = await POST(request('openai'));
    const data = await response.json();

    expect(data.valid).toBe(false);
    expect(data.source).toBe('none');
    expect(data.failureCategory).toBe('credential_unavailable');
    expect(mockDiscoverModels).not.toHaveBeenCalled();
    expect(mockExecuteAICompletion).not.toHaveBeenCalled();
  });
});
