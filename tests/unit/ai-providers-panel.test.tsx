import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AIProvidersPanel } from '@/components/dashboard/ai-providers-panel';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const localProvider = {
  id: 'local',
  label: 'Local LLM (custom endpoint)',
  kind: 'api-key',
  consumerNote: 'Local OpenAI-compatible chat-completions endpoint.',
  envVar: 'AI_LOCAL_ENDPOINT',
  defaultModel: 'local-default',
  docUrl: 'https://ollama.com',
  supportsStreaming: false,
  supportsTools: false,
  platformConfigured: false,
  userConnected: true,
  userStatus: 'active',
  userCredentialHint: 'http://127.0.0.1:11434/v1/…',
  userLastValidatedAt: null,
  userLastError: null,
  userModelPreferences: { defaultModel: 'qwen2.5:3b' },
  available: true,
  source: 'user',
};

const openAIProvider = {
  id: 'openai',
  label: 'OpenAI API',
  kind: 'api-key',
  consumerNote: 'OpenAI Platform API.',
  envVar: 'OPENAI_API_KEY',
  defaultModel: 'gpt-4o',
  docUrl: 'https://platform.openai.com/api-keys',
  supportsStreaming: true,
  supportsTools: true,
  platformConfigured: false,
  userConnected: false,
  userStatus: null,
  userCredentialHint: null,
  userLastValidatedAt: null,
  userLastError: null,
  userModelPreferences: null,
  available: false,
  source: 'none',
};

describe('AIProvidersPanel', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('loads provider state and metadata-only execution history; saves a local model preference', async () => {
    const user = userEvent.setup();
    let currentLocalProvider = { ...localProvider };
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      let body: Record<string, unknown> | undefined;
      if (typeof init?.body === 'string') {
        body = JSON.parse(init.body) as Record<string, unknown>;
      }
      requests.push({ url, method, body });

      if (url === '/api/integrations/ai-providers' && method === 'GET') {
        return new Response(JSON.stringify({
          providers: [currentLocalProvider, openAIProvider],
          defaultProvider: 'z-ai',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url.startsWith('/api/integrations/ai-providers/models?provider=local')) {
        return new Response(JSON.stringify({
          provider: 'local',
          source: 'catalog',
          models: [{
            modelId: 'qwen2.5:3b',
            displayName: 'Qwen 2.5 3B',
            source: 'catalog',
            contextLength: 32768,
            supportsVision: false,
            supportsTools: false,
            supportsStructuredOutput: false,
            supportsReasoning: false,
            inputModalities: ['text'],
            outputModalities: ['text'],
            availability: 'available',
            lastVerifiedAt: '2026-12-09T00:00:00.000Z',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url === '/api/integrations/ai-providers/executions?limit=20') {
        return new Response(JSON.stringify({
          executions: [{
            id: 'execution-1',
            provider: 'local',
            model: 'qwen2.5:3b',
            role: 'researcher',
            status: 'COMPLETED',
            actionType: 'agent_graph',
            attempt: 1,
            durationMs: 1200,
            tokensUsed: 42,
            createdAt: '2026-12-09T05:00:00.000Z',
            finishedAt: '2026-12-09T05:00:01.200Z',
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url === '/api/integrations/ai-providers' && method === 'POST') {
        if (body?.action === 'update-model-preferences') {
          const prefs = body.modelPreferences as { defaultModel?: string };
          currentLocalProvider = {
            ...currentLocalProvider,
            userModelPreferences: { defaultModel: prefs.defaultModel },
          };
          return new Response(JSON.stringify({ updated: true }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
      }

      return new Response(JSON.stringify({ error: 'Unexpected test request' }), {
        status: 404, headers: { 'content-type': 'application/json' },
      });
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<AIProvidersPanel />);

    expect(await screen.findByText('AI Providers')).toBeTruthy();
    expect(await screen.findByText('Recent model executions')).toBeTruthy();
    expect(await screen.findByText('local · qwen2.5:3b')).toBeTruthy();
    expect(screen.getByPlaceholderText('openai API key').getAttribute('type')).toBe('password');
    expect(screen.queryByText(/prompt body|generated private content/i)).toBeNull();

    const modelInput = screen.getByPlaceholderText('Local model ID (e.g. qwen2.5:3b)');
    await user.clear(modelInput);
    await user.type(modelInput, 'qwen2.5:3b-instruct');
    await user.click(screen.getByRole('button', { name: 'Save model' }));

    await waitFor(() => {
      expect(requests.some((request) =>
        request.method === 'POST' &&
        request.body?.action === 'update-model-preferences' &&
        (request.body.modelPreferences as { defaultModel?: string })?.defaultModel === 'qwen2.5:3b-instruct'
      )).toBe(true);
    });
  });
});
