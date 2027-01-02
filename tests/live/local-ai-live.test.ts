import { describe, expect, it, vi } from 'vitest';

const mockDb = vi.hoisted(() => ({
  usageTracking: { upsert: vi.fn().mockResolvedValue({}) },
  agent: { findFirst: vi.fn(async () => ({ id: 'agent-1' })) },
  workflowExecution: {
    findUnique: vi.fn().mockResolvedValue(null),
    findFirst: vi.fn(async () => null),
  },
  lead: { findFirst: vi.fn(async () => null) },
}));

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'aqos-live-local-verification' }),
}));
vi.mock('@/lib/ai/agent-runtime', () => ({
  runAgent: vi.fn(),
}));
vi.mock('@/lib/compliance/consent-enforcement', () => ({
  hasConsent: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/ai/user-ai-provider-service', () => ({
  resolveProviderApiKey: vi.fn(async () => ({
    apiKey: process.env.AQOS_LOCAL_ENDPOINT || 'http://127.0.0.1:11434/v1/chat/completions',
    source: 'platform',
  })),
  markProviderInvalid: vi.fn(),
}));
vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: vi.fn(() => ({
    resolved: false, path: null, hasBaseUrl: false, hasApiKey: false, hasToken: false,
    reason: 'not used by the local-provider live test',
  })),
}));
vi.mock('@/lib/workflow-ai-retry', () => ({
  withAiRateLimitRetry: vi.fn(async (operation: () => Promise<unknown>) => operation()),
  tryWithAiRateLimitRetry: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));
vi.mock('@/lib/model-invocation', () => ({
  findInvocationByKey: vi.fn(async () => null),
  createRunningInvocation: vi.fn(async () => ({ id: 'live-invocation' })),
  reopenInvocationForRetry: vi.fn(async (id: string) => ({ id, attempt: 1 })),
  completeInvocation: vi.fn(async () => undefined),
  failInvocation: vi.fn(async () => undefined),
  cancelInvocation: vi.fn(async () => undefined),
}));
vi.mock('@/lib/execution-activity', () => ({
  logExecutionActivity: vi.fn(async () => undefined),
}));

import { executeAICompletion } from '@/lib/ai/ai-provider';
import { POST as runAgentRoute } from '@/app/api/agents/[id]/run/route';
import { NextRequest } from 'next/server';

const enabled = process.env.AQOS_LIVE_PROVIDER_TESTS === '1';
const liveDescribe = enabled ? describe : describe.skip;
const endpoint = process.env.AQOS_LOCAL_ENDPOINT || 'http://127.0.0.1:11434/v1/chat/completions';
const model = process.env.AQOS_LOCAL_MODEL || 'qwen2.5:3b';
const ollamaBaseUrl = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';

liveDescribe('LIVE local-provider verification (real Ollama HTTP; isolated auth and persistence)', () => {
  it('proves overlapping inference and runs a dependency graph plus synthesis', async () => {
    const tagsResponse = await fetch(`${ollamaBaseUrl}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!tagsResponse.ok) {
      throw new Error(`Ollama is not reachable at ${ollamaBaseUrl}: HTTP ${tagsResponse.status}`);
    }
    const tags = await tagsResponse.json() as {
      models?: Array<{ name: string }>;
    };
    const installed = tags.models?.map((entry) => entry.name) ?? [];
    if (!installed.some((name) => name === model || name.startsWith(`${model}:`))) {
      throw new Error(
        `Ollama model "${model}" is not installed. Install it with: ollama pull ${model}`
      );
    }

    const originalFetch = globalThis.fetch;
    let activeRequests = 0;
    let maxConcurrentRequests = 0;
    let localRequestCount = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === endpoint) {
        activeRequests++;
        localRequestCount++;
        maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
        try {
          return await originalFetch(input, init);
        } finally {
          activeRequests--;
        }
      }
      return originalFetch(input, init);
    });

    const completionConfig = {
      provider: 'local' as const,
      model,
      maxTokens: 48,
      temperature: 0,
      timeout: 120000,
      retries: 0,
    };
    const prompt = (index: number) => [
      { role: 'user' as const, content: `Live concurrency probe ${index}. Reply in one short sentence.` },
    ];

    const startedAt = Date.now();
    const parallelResults = await Promise.all([1, 2, 3].map((index) =>
      executeAICompletion(
        { messages: prompt(index), config: completionConfig },
        'aqos-live-local-verification',
        `live_parallel_probe_${index}`,
        { credential: endpoint },
      )
    ));
    const parallelDurationMs = Date.now() - startedAt;

    expect(localRequestCount).toBe(3);
    expect(maxConcurrentRequests).toBeGreaterThan(1);
    const parallelMaxInFlight = maxConcurrentRequests;
    for (const result of parallelResults) {
      expect(result.success, result.error).toBe(true);
      expect(result.content.trim().length).toBeGreaterThan(0);
      expect(result.provider).toBe('local');
      expect(result.model).toBe(model);
    }

    localRequestCount = 0;
    maxConcurrentRequests = 0;
    const tasks = [
      {
        id: 'research',
        name: 'Research agent',
        role: 'researcher',
        basePrompt: 'Give one concise observation about reliable software testing.',
        modelStrategy: 'SINGLE',
        models: [{ provider: 'local', model, role: 'researcher' }],
      },
      {
        id: 'critic',
        name: 'Critic agent',
        role: 'critic',
        basePrompt: 'Give one concise risk to check before shipping software.',
        modelStrategy: 'SINGLE',
        models: [{ provider: 'local', model, role: 'critic' }],
      },
      {
        id: 'synthesis-input',
        name: 'Synthesis input agent',
        role: 'planner',
        dependsOn: ['research', 'critic'],
        basePrompt: 'Combine the upstream findings into two practical verification steps.',
        modelStrategy: 'SINGLE',
        models: [{ provider: 'local', model, role: 'planner' }],
      },
    ];

    const graphRequest = new NextRequest('http://localhost/api/agents/agent-1/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'graph',
        tasks,
        synthesize: true,
        synthesizerProvider: 'local',
        synthesizerModel: model,
        agentConcurrency: 2,
      }),
    });
    const graphResponse = await runAgentRoute(graphRequest, {
      params: Promise.resolve({ id: 'agent-1' }),
    });
    const graphPayload = await graphResponse.json() as {
      graph: {
        success: boolean;
        agents: unknown[];
        skippedTaskIds: string[];
        synthesis?: { success: boolean; content?: string };
        correlationId: string;
      };
    };
    const graph = graphPayload.graph;

    expect(graphResponse.status).toBe(200);
    expect(graph.success).toBe(true);
    expect(graph.agents).toHaveLength(3);
    expect(graph.skippedTaskIds).toEqual([]);
    expect(graph.synthesis?.success).toBe(true);
    expect((graph.synthesis?.content || '').trim().length).toBeGreaterThan(0);
    expect(localRequestCount).toBe(4);
    expect(maxConcurrentRequests).toBeGreaterThan(1);

    console.info('[AQ-OS live local verification]', {
      provider: 'local',
      model,
      parallelRequests: parallelResults.length,
      parallelMaxInFlight,
      parallelDurationMs,
      graphAgents: graph.agents.length,
      graphSynthesis: graph.synthesis?.success,
      graphProviderRequests: localRequestCount,
      graphMaxInFlight: maxConcurrentRequests,
      correlationId: graph.correlationId,
    });
  }, 300000);
});
