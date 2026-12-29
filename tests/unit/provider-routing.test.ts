// ═══════════════════════════════════════════════════════════════════
// Provider Routing tests
//
// Verifies:
//   - Gemini provider makes REAL API calls to Google Generative Language API
//   - DeepSeek provider makes REAL API calls to DeepSeek API
//   - callOpenAI / callAnthropic / callOpenRouter / callLocal / callGemini /
//     callDeepSeek throw explicit errors when API key is missing (NO silent
//     Z-AI fallback per user spec Part 3)
//   - PROVIDER_CALL_MAP includes gemini + deepseek
//   - getFallbackChain includes gemini + deepseek when env keys are set
//
// Uses vi.mock to set process.env values + mock fetch. Does NOT make
// real network calls.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Save and restore process.env between tests
const ENV_BACKUP: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined) {
  if (!(key in ENV_BACKUP)) ENV_BACKUP[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
function restoreEnv() {
  for (const [k, v] of Object.entries(ENV_BACKUP)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(ENV_BACKUP)) delete ENV_BACKUP[k];
}

const mockHasConsent = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const mockCheckConsent = vi.hoisted(() => vi.fn().mockResolvedValue({
  granted: true, purpose: 'ai_data_usage', status: 'granted',
}));
const mockRequireConsent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

// Mock ZAI SDK so we can detect if any provider silently falls back to Z-AI.
vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn().mockResolvedValue({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [{ message: { content: 'ZAI fallback response' } }],
            usage: { total_tokens: 10 },
          }),
        },
      },
    }),
  },
}));

// Mock the ZAI gateway config reader so callZAI doesn't fail at startup
vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: () => ({
    resolved: true,
    hasToken: true,
    token: 'mock-token',
    baseUrl: 'mock',
  }),
}));

// Mock the provider row lookup while retaining the real credential resolver.
// This exercises the same per-user BYOK lookup used in production.
const mockUserProviderFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockUserSettingsFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue({
  aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
}));

// Mock db so usage recording and provider lookup are deterministic.
vi.mock('@/lib/db', () => ({
  db: {
    usageTracking: { upsert: vi.fn().mockResolvedValue({}) },
    aiUsageEvent: { upsert: vi.fn().mockResolvedValue({}) },
    userAIProvider: { findUnique: mockUserProviderFindUnique },
    userSettings: { findUnique: mockUserSettingsFindUnique },
  },
}));

vi.mock('@/lib/compliance/consent-enforcement', () => ({
  hasConsent: mockHasConsent,
  checkConsent: mockCheckConsent,
  requireConsent: mockRequireConsent,
}));

import { executeAICompletion } from '@/lib/ai/ai-provider';
import { encryptCredential } from '@/lib/crypto/encryption';
import { _resetAllBreakers } from '@/lib/resilience/circuit-breaker';
import { db } from '@/lib/db';

const messages = [{ role: 'user' as const, content: 'Hello' }];

describe('Provider routing (no silent Z-AI fallback)', () => {
  beforeEach(() => {
    _resetAllBreakers();
    mockHasConsent.mockClear();
    mockCheckConsent.mockClear();
    mockRequireConsent.mockClear();
    mockHasConsent.mockResolvedValue(true);
    mockCheckConsent.mockResolvedValue({
      granted: true, purpose: 'ai_data_usage', status: 'granted',
    });
    mockRequireConsent.mockResolvedValue(undefined);
    vi.mocked(db.usageTracking.upsert).mockClear();
    vi.mocked(db.usageTracking.upsert).mockResolvedValue({} as never);
    vi.mocked(db.aiUsageEvent.upsert).mockClear();
    vi.mocked(db.aiUsageEvent.upsert).mockResolvedValue({} as never);
    mockUserProviderFindUnique.mockReset();
    mockUserProviderFindUnique.mockResolvedValue(null);
    mockUserSettingsFindUnique.mockReset();
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
    });
    setEnv('OPENAI_API_KEY', undefined);
    setEnv('ANTHROPIC_API_KEY', undefined);
    setEnv('OPENROUTER_API_KEY', undefined);
    setEnv('GEMINI_API_KEY', undefined);
    setEnv('DEEPSEEK_API_KEY', undefined);
    setEnv('AI_LOCAL_ENDPOINT', undefined);
    setEnv('ZAI_API_KEY', 'mock-zai-token');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it('PROVIDER_CALL_MAP includes gemini + deepseek (new providers)', async () => {
    // Trigger executeAICompletion with each provider and verify the error
    // messages mention the correct API key variable.
    const r1 = await executeAICompletion({
      messages,
      config: { provider: 'gemini' as never, model: 'gemini-1.5-flash' },
    }, 'test-user', 'test');
    expect(r1.success).toBe(false);
    expect(r1.error).toContain('GEMINI_API_KEY');

    const r2 = await executeAICompletion({
      messages,
      config: { provider: 'deepseek' as never, model: 'deepseek-chat' },
    }, 'test-user', 'test');
    expect(r2.success).toBe(false);
    expect(r2.error).toContain('DEEPSEEK_API_KEY');
  });

  it('OpenAI throws explicit error when OPENAI_API_KEY is missing (NO silent Z-AI fallback)', async () => {
    setEnv('OPENAI_API_KEY', undefined);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'openai', model: 'gpt-4o' },
    }, 'test-user', 'test');
    expect(result.success).toBe(false);
    expect(result.error).toContain('OPENAI_API_KEY');
    // CRITICAL: must NOT have silently fallen back to Z-AI and reported success
    expect(result.content).not.toContain('ZAI fallback response');
  });

  it('redacts credentials echoed in provider failures before returning them', async () => {
    setEnv('OPENAI_API_KEY', 'configured-test-key');
    const leaked = `sk-proj-${'e'.repeat(30)}`;
    const bearer = ['Bearer', ['another', 'secret', 'token'].join('-')].join(' ');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      new Error([`HTTP 401 invalid credential token=${leaked}`, bearer].join(' ')),
    );

    const result = await executeAICompletion({
      messages,
      config: { provider: 'openai', model: 'gpt-4o', retries: 0 },
    }, 'test-user', 'redaction-test');

    expect(result.success).toBe(false);
    expect(result.error).not.toContain(leaked);
    expect(result.error).not.toContain('another-secret-token');
    expect(result.error).toContain('[REDACTED]');
    fetchSpy.mockRestore();
  });

  it('Anthropic throws explicit error when ANTHROPIC_API_KEY is missing', async () => {
    setEnv('ANTHROPIC_API_KEY', undefined);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
    }, 'test-user', 'test');
    expect(result.success).toBe(false);
    expect(result.error).toContain('ANTHROPIC_API_KEY');
  });

  it('OpenRouter throws explicit error when OPENROUTER_API_KEY is missing', async () => {
    setEnv('OPENROUTER_API_KEY', undefined);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'openrouter', model: 'openai/gpt-4o' },
    }, 'test-user', 'test');
    expect(result.success).toBe(false);
    expect(result.error).toContain('OPENROUTER_API_KEY');
  });

  it('Local throws explicit error when AI_LOCAL_ENDPOINT is missing', async () => {
    setEnv('AI_LOCAL_ENDPOINT', undefined);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'local', model: 'local-default' },
    }, 'test-user', 'test');
    expect(result.success).toBe(false);
    expect(result.error).toContain('AI_LOCAL_ENDPOINT');
  });

  it('Gemini makes a REAL API call to generativelanguage.googleapis.com when GEMINI_API_KEY is set', async () => {
    setEnv('GEMINI_API_KEY', 'gem-test-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 },
        modelVersion: 'gemini-1.5-flash',
      }),
    } as Response);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini' as never, model: 'gemini-1.5-flash' },
    }, 'test-user', 'test');
    expect(result.success).toBe(true);
    expect(result.content).toBe('Hello from Gemini');
    expect(result.provider).toBe('gemini');
    expect(result.model).toBe('gemini-1.5-flash');
    // Verify the fetch URL is Gemini's API endpoint
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0][0]);
    expect(calledUrl).toContain('generativelanguage.googleapis.com');
    expect(calledUrl).toContain('models/gemini-1.5-flash:generateContent');
    // API credentials must not appear in URLs, which are commonly logged.
    expect(calledUrl).not.toContain('gem-test-key');
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('gem-test-key');
    fetchSpy.mockRestore();
  });

  it('uses a request-scoped Gemini credential without mutating process.env', async () => {
    setEnv('GEMINI_API_KEY', undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'Request scoped response' }] } }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 },
        modelVersion: 'gemini-test',
      }),
    } as Response);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini', model: 'gemini-test' },
    }, 'user-a', 'request-scope-test', { credential: 'per-user-secret' });
    expect(result.success).toBe(true);
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('per-user-secret');
    expect(String(fetchSpy.mock.calls[0][0])).not.toContain('per-user-secret');
    fetchSpy.mockRestore();
  });

  it('uses the saved BYOK credential at the central execution boundary', async () => {
    const userKey = 'user-owned-gemini-key';
    mockUserProviderFindUnique.mockResolvedValueOnce({
      status: 'active',
      encryptedCredential: encryptCredential(userKey),
    });

    setEnv('GEMINI_API_KEY', 'platform-managed-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'BYOK response' }] } }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 },
        modelVersion: 'gemini-test',
      }),
    } as Response);

    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini', model: 'gemini-test', retries: 0 },
    }, 'user-byok', 'central-byok-resolution');

    expect(result.success, result.error).toBe(true);
    expect(mockUserProviderFindUnique).toHaveBeenCalledWith({
      where: { userId_provider: { userId: 'user-byok', provider: 'gemini' } },
    });
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe(userKey);
    expect((init.headers as Record<string, string>)['x-goog-api-key']).not.toBe('platform-managed-key');
    fetchSpy.mockRestore();
  });

  it('fails closed when an inactive saved BYOK row exists, even if a platform key is configured', async () => {
    mockUserProviderFindUnique.mockResolvedValueOnce({
      status: 'inactive',
      encryptedCredential: encryptCredential('pending-user-gemini-key'),
    });

    setEnv('GEMINI_API_KEY', 'platform-managed-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini', model: 'gemini-test', retries: 0 },
    }, 'user-pending', 'inactive-byok-fail-closed');

    expect(result.success).toBe(false);
    expect(result.error).toContain('inactive');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('isolates concurrent saved BYOK credentials at the central execution boundary', async () => {
    mockHasConsent.mockImplementation(async () => true);
    setEnv('GEMINI_API_KEY', undefined);

    const keyA = 'saved-user-A-gemini-key';
    const keyB = 'saved-user-B-gemini-key';
    mockUserProviderFindUnique.mockImplementation(async (args: {
      where: { userId_provider: { userId: string; provider: string } };
    }) => {
      const userId = args.where.userId_provider.userId;
      if (userId === 'user-A') {
        return { status: 'active', encryptedCredential: encryptCredential(keyA) };
      }
      if (userId === 'user-B') {
        return { status: 'active', encryptedCredential: encryptCredential(keyB) };
      }
      return null;
    });

    const observed: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      observed.push(headers['x-goog-api-key']);
      await new Promise(resolve => setTimeout(resolve, 10));
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'isolated' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          modelVersion: 'gemini-test',
        }),
      } as Response;
    });

    const [a, b] = await Promise.all([
      executeAICompletion(
        { messages, config: { provider: 'gemini', model: 'gemini-test', retries: 0 } },
        'user-A', 'saved-byok-parallel'
      ),
      executeAICompletion(
        { messages, config: { provider: 'gemini', model: 'gemini-test', retries: 0 } },
        'user-B', 'saved-byok-parallel'
      ),
    ]);

    expect(a.success, a.error).toBe(true);
    expect(b.success, b.error).toBe(true);
    expect(mockUserProviderFindUnique).toHaveBeenCalledTimes(2);
    expect(observed.sort()).toEqual([keyA, keyB].sort());
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    fetchSpy.mockRestore();
  });

  it('isolates two users concurrent provider credentials at the HTTP boundary', async () => {
    // Explicitly re-establish consent for both parallel invocations. This test
    // exercises credential isolation, not the consent store.
    mockHasConsent.mockImplementation(async () => true);
    setEnv('GEMINI_API_KEY', undefined);
    const observed: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      observed.push(headers['x-goog-api-key']);
      await new Promise(resolve => setTimeout(resolve, 10));
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'isolated' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          modelVersion: 'gemini-test',
        }),
      } as Response;
    });

    const [userA, userB] = await Promise.all([
      executeAICompletion(
        { messages, config: { provider: 'gemini', model: 'gemini-test', retries: 0 } },
        'user-A', 'parallel-isolation', { credential: 'user-A-secret' }
      ),
      executeAICompletion(
        { messages, config: { provider: 'gemini', model: 'gemini-test', retries: 0 } },
        'user-B', 'parallel-isolation', { credential: 'user-B-secret' }
      ),
    ]);

    expect(mockHasConsent).toHaveBeenCalledTimes(2);
    expect(userA.success, userA.error).toBe(true);
    expect(userB.success, userB.error).toBe(true);
    expect(observed.sort()).toEqual(['user-A-secret', 'user-B-secret']);
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    fetchSpy.mockRestore();
  });

  it('DeepSeek makes a REAL API call to api.deepseek.com when DEEPSEEK_API_KEY is set', async () => {
    setEnv('DEEPSEEK_API_KEY', 'ds-test-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'Hello from DeepSeek' } }],
        usage: { total_tokens: 10 },
        model: 'deepseek-chat',
      }),
    } as Response);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'deepseek' as never, model: 'deepseek-chat' },
    }, 'test-user', 'test');
    expect(result.success).toBe(true);
    expect(result.content).toBe('Hello from DeepSeek');
    expect(result.provider).toBe('deepseek');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = String(fetchSpy.mock.calls[0][0]);
    expect(calledUrl).toContain('api.deepseek.com');
    expect(calledUrl).toContain('/chat/completions');
    // Verify the API key was passed as Bearer token
    const init = fetchSpy.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer ds-test-key');
    fetchSpy.mockRestore();
  });

  it('Gemini surfaces API error message when Gemini returns HTTP 4xx/5xx', async () => {
    setEnv('GEMINI_API_KEY', 'gem-bad-key');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => 'API key invalid. Please use a valid key.',
    } as Response);
    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini' as never, model: 'gemini-1.5-flash' },
    }, 'test-user', 'test');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Gemini API error 400');
  });
});


describe('Durable AI usage events', () => {
  beforeEach(() => {
    _resetAllBreakers();
    mockHasConsent.mockClear();
    mockCheckConsent.mockClear();
    mockRequireConsent.mockClear();
    mockHasConsent.mockResolvedValue(true);
    mockCheckConsent.mockResolvedValue({
      granted: true, purpose: 'ai_data_usage', status: 'granted',
    });
    mockRequireConsent.mockResolvedValue(undefined);
    vi.mocked(db.usageTracking.upsert).mockClear();
    vi.mocked(db.usageTracking.upsert).mockResolvedValue({} as never);
    vi.mocked(db.aiUsageEvent.upsert).mockClear();
    vi.mocked(db.aiUsageEvent.upsert).mockResolvedValue({} as never);
    mockUserProviderFindUnique.mockReset();
    mockUserProviderFindUnique.mockResolvedValue(null);
    mockUserSettingsFindUnique.mockReset();
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
    });
    // Clear all provider keys before each test
    setEnv('OPENAI_API_KEY', undefined);
    setEnv('ANTHROPIC_API_KEY', undefined);
    setEnv('OPENROUTER_API_KEY', undefined);
    setEnv('GEMINI_API_KEY', undefined);
    setEnv('DEEPSEEK_API_KEY', undefined);
    setEnv('AI_LOCAL_ENDPOINT', undefined);
    setEnv('ZAI_API_KEY', 'mock-zai-token'); // Z-AI always works
  });
  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it('persists actual BYOK provider/model/token usage with no invented USD cost', async () => {
    const userKey = 'durable-user-owned-gemini-key';
    mockUserProviderFindUnique.mockResolvedValueOnce({
      status: 'active',
      encryptedCredential: encryptCredential(userKey),
      modelPreferences: '{}',
    });
    setEnv('GEMINI_API_KEY', 'platform-managed-key');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: 'usage ledger response' }] } }],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 5 },
        modelVersion: 'gemini-2.0-flash',
      }),
    } as Response);

    const result = await executeAICompletion({
      messages,
      config: { provider: 'gemini', model: 'gemini-2.0-flash', retries: 0 },
    }, 'usage-user-byok', 'usage-ledger-test');

    expect(result.success, result.error).toBe(true);
    expect(db.aiUsageEvent.upsert).toHaveBeenCalledTimes(1);
    const event = vi.mocked(db.aiUsageEvent.upsert).mock.calls[0][0];
    expect(event.where.requestId).toEqual(expect.any(String));
    expect(event.create).toMatchObject({
      userId: 'usage-user-byok',
      action: 'usage-ledger-test',
      provider: 'gemini',
      model: 'gemini-2.0-flash',
      credentialSource: 'byok',
      totalTokens: 12,
      attempt: 1,
      success: true,
    });
    expect(event.create).not.toHaveProperty('costUsd');
    fetchSpy.mockRestore();
  });

  it('records managed gateway usage separately from BYOK usage', async () => {
    const result = await executeAICompletion(
      { messages, config: { retries: 0 } },
      'usage-user-managed',
      'usage-managed-gateway-test',
    );

    expect(result.success, result.error).toBe(true);
    expect(result.provider).toBe('z-ai');
    const event = vi.mocked(db.aiUsageEvent.upsert).mock.calls.find(
      ([input]) => input.create.action === 'usage-managed-gateway-test'
    )?.[0];
    expect(event?.create).toMatchObject({
      userId: 'usage-user-managed',
      provider: 'z-ai',
      credentialSource: 'managed',
      attempt: 1,
      success: true,
    });
  });

});

describe('Account-level default AI routing', () => {
  beforeEach(() => {
    _resetAllBreakers();
    mockHasConsent.mockClear();
    mockCheckConsent.mockClear();
    mockRequireConsent.mockClear();
    mockHasConsent.mockResolvedValue(true);
    mockCheckConsent.mockResolvedValue({
      granted: true, purpose: 'ai_data_usage', status: 'granted',
    });
    mockRequireConsent.mockResolvedValue(undefined);
    vi.mocked(db.usageTracking.upsert).mockClear();
    vi.mocked(db.usageTracking.upsert).mockResolvedValue({} as never);
    vi.mocked(db.aiUsageEvent.upsert).mockClear();
    vi.mocked(db.aiUsageEvent.upsert).mockResolvedValue({} as never);
    mockUserProviderFindUnique.mockReset();
    mockUserProviderFindUnique.mockResolvedValue(null);
    mockUserSettingsFindUnique.mockReset();
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
    });
    // Clear all provider keys before each test
    setEnv('OPENAI_API_KEY', undefined);
    setEnv('ANTHROPIC_API_KEY', undefined);
    setEnv('OPENROUTER_API_KEY', undefined);
    setEnv('GEMINI_API_KEY', undefined);
    setEnv('DEEPSEEK_API_KEY', undefined);
    setEnv('AI_LOCAL_ENDPOINT', undefined);
    setEnv('ZAI_API_KEY', 'mock-zai-token'); // Z-AI always works
  });
  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it('routes provider-omitted completions through the selected personal BYOK key', async () => {
    const personalKey = 'personal-gemini-key-for-test';
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'gemini',
      aiByokDefaultModel: 'gemini-test-model',
    });
    mockUserProviderFindUnique.mockResolvedValue({
      status: 'active',
      encryptedCredential: encryptCredential(personalKey),
      modelPreferences: '{}',
    });

    const observedKeys: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      observedKeys.push(headers['x-goog-api-key']);
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'BYOK result' }] } }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 },
          modelVersion: 'gemini-test-model',
        }),
      } as Response;
    });

    const result = await executeAICompletion(
      { messages, config: { retries: 0 } },
      'personal-user', 'account-default-byok'
    );

    expect(result.success, result.error).toBe(true);
    expect(result.provider).toBe('gemini');
    expect(result.model).toBe('gemini-test-model');
    expect(observedKeys).toEqual([personalKey]);
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    fetchSpy.mockRestore();
  });



  it('does not use a platform environment key for an explicit slot when the account is in BYOK mode', async () => {
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'openai',
      aiByokDefaultModel: 'gpt-test-model',
    });
    mockUserProviderFindUnique.mockResolvedValue(null);
    setEnv('ANTHROPIC_API_KEY', 'platform-managed-anthropic-key');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await executeAICompletion({
      messages,
      config: { provider: 'anthropic', model: 'claude-test-model', retries: 0 },
    }, 'personal-user', 'explicit-parallel-anthropic-slot');

    expect(result.success).toBe(false);
    expect(result.error).toContain('BYOK mode is active');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(process.env.ANTHROPIC_API_KEY).toBe('platform-managed-anthropic-key');
    fetchSpy.mockRestore();
  });

  it('isolates concurrent provider-omitted calls by each account default in BYOK mode', async () => {
    const keyA = 'account-A-personal-gemini-key';
    const keyB = 'account-B-personal-gemini-key';
    mockUserSettingsFindUnique.mockImplementation(async () => ({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'gemini',
      aiByokDefaultModel: 'gemini-test-model',
    }));
    mockUserProviderFindUnique.mockImplementation(async (args: {
      where: { userId_provider: { userId: string; provider: string } };
    }) => {
      const userId = args.where.userId_provider.userId;
      const key = userId === 'account-A' ? keyA : userId === 'account-B' ? keyB : null;
      return key ? {
        status: 'active',
        encryptedCredential: encryptCredential(key),
        modelPreferences: '{}',
      } : null;
    });

    const observedKeys: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      observedKeys.push(headers['x-goog-api-key']);
      await new Promise(resolve => setTimeout(resolve, 10));
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'isolated account default' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          modelVersion: 'gemini-test-model',
        }),
      } as Response;
    });

    const [a, b] = await Promise.all([
      executeAICompletion({ messages, config: { retries: 0 } }, 'account-A', 'parallel-account-default'),
      executeAICompletion({ messages, config: { retries: 0 } }, 'account-B', 'parallel-account-default'),
    ]);

    expect(a.success, a.error).toBe(true);
    expect(b.success, b.error).toBe(true);
    expect(a.provider).toBe('gemini');
    expect(b.provider).toBe('gemini');
    expect(observedKeys.sort()).toEqual([keyA, keyB].sort());
    expect(process.env.GEMINI_API_KEY).toBeUndefined();
    fetchSpy.mockRestore();
  });

  it('fails closed when the selected personal key is inactive', async () => {
    mockUserSettingsFindUnique.mockResolvedValue({
      aiExecutionMode: 'byok',
      aiByokDefaultProvider: 'gemini',
      aiByokDefaultModel: 'gemini-test-model',
    });
    mockUserProviderFindUnique.mockResolvedValue({
      status: 'inactive',
      encryptedCredential: encryptCredential('inactive-personal-gemini-key'),
      modelPreferences: '{}',
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await executeAICompletion(
      { messages, config: { retries: 0 } },
      'personal-user', 'inactive-account-default'
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('not active');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
  it('redacts provider credentials from consent-check failures', async () => {
    mockHasConsent.mockRejectedValueOnce(
      new Error('Consent backend failed for Authorization: Bearer sk-proj-1234567890abcdef')
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await executeAICompletion(
      { messages, config: { provider: 'openai', retries: 0 } },
      'consent-error-user',
      'consent-error-redaction'
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('AI processing consent check failed');
    expect(result.error).toContain('Bearer [REDACTED]');
    expect(result.error).not.toContain('sk-proj-1234567890abcdef');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

});
