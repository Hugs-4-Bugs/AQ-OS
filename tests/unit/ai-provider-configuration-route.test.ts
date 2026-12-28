import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  listUserAIProviders: vi.fn(),
  isProviderAvailable: vi.fn(),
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
  isProviderAvailable: state.isProviderAvailable,
}));

vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: vi.fn(() => ({
    resolved: false,
    hasToken: false,
  })),
}));

import { GET } from '@/app/api/integrations/ai-providers/route';

function request() {
  return new NextRequest('http://localhost/api/integrations/ai-providers');
}

describe('GET /api/integrations/ai-providers availability projection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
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
