import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  discoverModelsForProvider: vi.fn(),
  getCachedDiscoveredModels: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-1' }),
}));

vi.mock('@/lib/ai/model-discovery', () => ({
  discoverModelsForProvider: state.discoverModelsForProvider,
  getCachedDiscoveredModels: state.getCachedDiscoveredModels,
}));

import { GET } from '@/app/api/integrations/ai-providers/models/route';

describe('GET /api/integrations/ai-providers/models diagnostic safety', () => {
  const leaked = ['sk-proj', '012345678901234567890123456789'].join('-');

  beforeEach(() => {
    vi.clearAllMocks();
    state.discoverModelsForProvider.mockResolvedValue({
      provider: 'openai',
      source: 'live',
      exercisedCredential: true,
      models: [],
      message: 'Live discovery failed',
      error: `HTTP 401 invalid API key token=${leaked}`,
    });
  });

  it('redacts credential material in live refresh errors', async () => {
    const request = new NextRequest(
      'http://localhost/api/integrations/ai-providers/models?provider=openai&refresh=1',
    );
    const response = await GET(request);
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.error).not.toContain('sk-proj-012345678901234567890123456789');
    expect(data.error).toContain('[REDACTED]');
    expect(state.discoverModelsForProvider).toHaveBeenCalledWith({
      userId: 'user-1',
      provider: 'openai',
    });
  });
});
