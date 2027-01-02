import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecuteAICompletion = vi.hoisted(() => vi.fn());
const mockDb = vi.hoisted(() => ({
  lead: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
  },
  conversationMessage: { findMany: vi.fn() },
}));

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));

describe('Semantic vector account-provider routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteAICompletion.mockResolvedValue({
      success: true,
      content: JSON.stringify(Array.from({ length: 64 }, (_, i) => (i - 32) / 32)),
      provider: 'openai',
      model: 'text-model-for-test',
      tokensUsed: 70,
      latencyMs: 4,
      retries: 0,
    });
    mockDb.lead.findMany.mockResolvedValue([]);
    mockDb.lead.findFirst.mockResolvedValue(null);
    mockDb.lead.updateMany.mockResolvedValue({ count: 0 });
    mockDb.conversationMessage.findMany.mockResolvedValue([]);
  });

  it('routes semantic encoding through the selected account provider', async () => {
    const { generateEmbedding } = await import('@/lib/vector-search-service');
    const vector = await generateEmbedding('lead context', 'user-vector-1');

    expect(vector).toHaveLength(64);
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'system' }),
          expect.objectContaining({ role: 'user' }),
        ]),
        config: expect.objectContaining({ temperature: 0 }),
      }),
      'user-vector-1',
      'semantic_embedding_generation',
    );
  });

  it('uses the authenticated owner during lead semantic search', async () => {
    const { searchSimilarLeads } = await import('@/lib/vector-search-service');
    const results = await searchSimilarLeads('find similar businesses', 'user-search-1');

    expect(results).toEqual([]);
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.any(Object),
      'user-search-1',
      'semantic_embedding_generation',
    );
    expect(mockDb.lead.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-search-1' }),
      }),
    );
  });

  it('returns the existing zero-vector fallback when the selected provider fails', async () => {
    mockExecuteAICompletion.mockResolvedValue({
      success: false,
      content: '',
      provider: 'openai',
      model: 'text-model-for-test',
      tokensUsed: 0,
      latencyMs: 1,
      retries: 0,
      error: 'Provider is not configured',
    });

    const { generateEmbedding } = await import('@/lib/vector-search-service');
    const vector = await generateEmbedding('lead context', 'user-vector-2');

    expect(vector).toHaveLength(64);
    expect(vector.every((value) => value === 0)).toBe(true);
  });
});
