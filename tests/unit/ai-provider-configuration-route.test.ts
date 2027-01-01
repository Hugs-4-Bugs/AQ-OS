import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  listUserAIProviders: vi.fn(),
  isProviderAvailable: vi.fn(),
  getUserAIRoutingPreferences: vi.fn(),
  updateUserAIRoutingPreferences: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-1' }),
}));

vi.mock('@/lib/ai/user-ai-provider-service', () => ({
  connectUserAIProvider: vi.fn(),
  disconnectUserAIProvider: vi.fn(),
  listUserAIProviders: state.listUserAIProviders,
  updateUserAIProviderModelPreferences: vi.fn(),
  getUserAIRoutingPreferences: state.getUserAIRoutingPreferences,
  updateUserAIRoutingPreferences: state.updateUserAIRoutingPreferences,
  isProviderAvailable: state.isProviderAvailable,
}));

vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: vi.fn(() => ({
    resolved: false,
    hasToken: false,
  })),
}));

import { GET, POST } from '@/app/api/integrations/ai-providers/route';

function request(method = 'GET', body?: unknown) {
  return new NextRequest('http://localhost/api/integrations/ai-providers', {
    method,
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

describe('GET /api/integrations/ai-providers availability projection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    state.getUserAIRoutingPreferences.mockResolvedValue({
      mode: 'managed', defaultProvider: null, defaultModel: null,
    });
    state.updateUserAIRoutingPreferences.mockImplementation(async (input) => input);
    vi.stubEnv('OPENAI_API_KEY', 'sk-platform-configured-test-value');
    vi.stubEnv('ANTHROPIC_API_KEY', undefined);

    state.listUserAIProviders.mockResolvedValue([
      {
        id: 'byok-invalid',
        userId: 'user-1',
        provider: 'openai',
        credentialHint: 'sk-a***-last',
        modelPreferences: {},
        status: 'invalid',
        lastValidatedAt: null,
        lastValidationError: 'provider rejected credential',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: 'byok-active',
        userId: 'user-1',
        provider: 'anthropic',
        credentialHint: 'sk-a***-last',
        modelPreferences: {},
        status: 'active',
        lastValidatedAt: new Date(),
        lastValidationError: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    state.isProviderAvailable.mockImplementation(async (userId: string, provider: string) => {
      expect(userId).toBe('user-1');
      if (provider === 'openai') return { available: false, source: 'none' };
      if (provider === 'anthropic') return { available: true, source: 'user' };
      return { available: false, source: 'none' };
    });
  });

  it('does not advertise platform fallback when an invalid BYOK row exists', async () => {
    const response = await GET(request());
    const data = await response.json();
    const openai = data.providers.find((provider: { id: string }) => provider.id === 'openai');

    expect(response.status).toBe(200);
    expect(openai).toMatchObject({
      platformConfigured: true,
      userConnected: true,
      userStatus: 'invalid',
      available: false,
      source: 'none',
    });
    expect(state.isProviderAvailable).toHaveBeenCalledWith('user-1', 'openai');
  });

  it('uses the same source classification as the execution resolver for active BYOK', async () => {
    const response = await GET(request());
    const data = await response.json();
    const anthropic = data.providers.find((provider: { id: string }) => provider.id === 'anthropic');

    expect(anthropic).toMatchObject({
      userConnected: true,
      userStatus: 'active',
      available: true,
      source: 'user',
    });
  });
});


describe('POST /api/integrations/ai-providers routing preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.updateUserAIRoutingPreferences.mockImplementation(async (input) => input);
  });

  it('persists an explicitly selected BYOK provider through the authenticated user scope', async () => {
    const response = await POST(request('POST', {
      action: 'update-routing-preferences',
      mode: 'byok',
      defaultProvider: 'anthropic',
      defaultModel: 'claude-test-model',
    }));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(state.updateUserAIRoutingPreferences).toHaveBeenCalledWith({
      userId: 'user-1',
      mode: 'byok',
      defaultProvider: 'anthropic',
      defaultModel: 'claude-test-model',
    });
    expect(data.routingPreferences.mode).toBe('byok');
  });

  it('rejects an invalid execution mode before writing preferences', async () => {
    const response = await POST(request('POST', {
      action: 'update-routing-preferences',
      mode: 'automatic-fallback',
    }));

    expect(response.status).toBe(400);
    expect(state.updateUserAIRoutingPreferences).not.toHaveBeenCalled();
  });
});

// ─── W2-A additions: connect/disconnect masking + user scoping ──────

describe('POST /api/integrations/ai-providers connect + disconnect', () => {
  const USER_API_KEY = 'sk-user-supplied-key-123';

  beforeEach(() => {
    vi.clearAllMocks();
    state.getUserAIRoutingPreferences.mockResolvedValue({
      mode: 'managed', defaultProvider: null, defaultModel: null,
    });
  });

  it('connects through the authenticated user scope and never echoes the key', async () => {
    const { connectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    vi.mocked(connectUserAIProvider).mockResolvedValue({
      id: 'byok-row-1',
      userId: 'user-1',
      provider: 'openai',
      credentialHint: 'sk-u***-123',
      modelPreferences: {},
      status: 'inactive',
      lastValidatedAt: null,
      lastValidationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const response = await POST(request('POST', { provider: 'openai', apiKey: USER_API_KEY }));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.connected).toBe(true);
    // The service receives the key server-side under the caller's own id…
    expect(vi.mocked(connectUserAIProvider)).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', provider: 'openai', apiKey: USER_API_KEY }),
    );
    // …but the response contains only the masked hint projection.
    expect(data.provider.credentialHint).toBe('sk-u***-123');
    expect(JSON.stringify(data)).not.toContain(USER_API_KEY);
  });

  it('disconnects through the authenticated user scope', async () => {
    const { disconnectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    vi.mocked(disconnectUserAIProvider).mockResolvedValue({ disconnected: true });

    const response = await POST(request('POST', { action: 'disconnect', provider: 'openai' }));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data).toEqual({ disconnected: true });
    expect(vi.mocked(disconnectUserAIProvider)).toHaveBeenCalledWith({
      userId: 'user-1',
      provider: 'openai',
    });
  });

  it('rejects an undersized key before the service is invoked', async () => {
    const { connectUserAIProvider } = await import('@/lib/ai/user-ai-provider-service');
    const response = await POST(request('POST', { provider: 'openai', apiKey: 'short' }));

    expect(response.status).toBe(400);
    expect(vi.mocked(connectUserAIProvider)).not.toHaveBeenCalled();
  });
});
