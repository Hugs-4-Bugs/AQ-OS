import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecuteAICompletion = vi.hoisted(() => vi.fn());

vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));

describe('Reply intelligence account-level routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes full reply analysis with the authenticated user identity', async () => {
    mockExecuteAICompletion.mockResolvedValue({
      success: true,
      content: JSON.stringify({
        sentiment: 'positive',
        intent: 'interested',
        buyingSignals: ['Asked for pricing'],
        objections: [],
        urgency: 'medium',
        recommendedAction: 'Send the pricing overview',
        leadQualification: 'warm',
        shouldAutoRespond: false,
      }),
      provider: 'openai',
      model: 'gpt-4o-mini',
      tokensUsed: 35,
      latencyMs: 5,
      retries: 0,
    });

    const { ReplyIntelligenceService } = await import('@/lib/reply-intelligence');
    const service = new ReplyIntelligenceService();
    const result = await service.analyzeReply('message-1', 'Please send pricing.', 'user-1');

    expect(result.intent).toBe('interested');
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'user' }),
        ]),
      }),
      'user-1',
      'reply_intelligence_analysis',
    );
  });

  it('does not call the provider when authenticated user identity is missing', async () => {
    const { ReplyIntelligenceService } = await import('@/lib/reply-intelligence');
    const service = new ReplyIntelligenceService();
    const result = await service.analyzeReply('message-2', 'Hello.', '');

    expect(result.intent).toBe('neutral');
    expect(mockExecuteAICompletion).not.toHaveBeenCalled();
  });

  it('routes lightweight intent classification with the authenticated user identity', async () => {
    mockExecuteAICompletion.mockResolvedValue({
      success: true,
      content: JSON.stringify({ intent: 'meeting_request', sentiment: 'positive' }),
      provider: 'gemini',
      model: 'gemini-test-model',
      tokensUsed: 10,
      latencyMs: 5,
      retries: 0,
    });

    const { ReplyIntelligenceService } = await import('@/lib/reply-intelligence');
    const service = new ReplyIntelligenceService();
    const result = await service.classifyIntent('Can we schedule a demo?', 'user-2');

    expect(result).toEqual({ intent: 'meeting_request', sentiment: 'positive' });
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'user' }),
        ]),
      }),
      'user-2',
      'reply_intelligence_classification',
    );
  });
});
