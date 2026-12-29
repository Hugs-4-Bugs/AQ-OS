import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecuteAICompletion = vi.hoisted(() => vi.fn());
const mockHasConsent = vi.hoisted(() => vi.fn());
const mockZaiCreate = vi.hoisted(() => vi.fn());
const mockZaiInvoke = vi.hoisted(() => vi.fn());
const mockDb = vi.hoisted(() => ({
  lead: {
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  auditLog: { create: vi.fn() },
  aiCostRecord: { create: vi.fn() },
}));

const lead = {
  id: 'lead-enrichment-1',
  userId: 'enrichment-user-1',
  orgId: null,
  isActive: true,
  deletedAt: null,
  businessName: 'Example Software',
  ownerName: null,
  website: null,
  email: null,
  phone: null,
  city: 'Bengaluru',
  country: 'India',
  niche: 'software',
  rating: null,
};

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: mockExecuteAICompletion,
}));
vi.mock('@/lib/compliance/consent-enforcement', () => ({
  hasConsent: mockHasConsent,
}));
vi.mock('@/lib/credit-service', () => ({
  deductCredits: vi.fn(async () => ({ success: true })),
  CREDIT_COSTS: { deep_analysis: 5 },
}));
vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: vi.fn(async () => {}),
}));
vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: vi.fn(() => true),
}));
vi.mock('@/lib/workspace-context', () => ({
  getActiveWorkspaceIdForUser: vi.fn(async () => null),
}));
vi.mock('z-ai-web-dev-sdk', () => ({
  default: { create: mockZaiCreate },
}));

describe('Lead enrichment account-provider routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHasConsent.mockResolvedValue(true);
    mockZaiInvoke.mockImplementation(async (name: string) => {
      if (name === 'web_search') return [];
      return { data: { html: '' } };
    });
    mockZaiCreate.mockResolvedValue({
      functions: { invoke: mockZaiInvoke },
    });
    mockDb.lead.findFirst.mockResolvedValue(lead);
    mockDb.lead.update.mockResolvedValue({ id: lead.id });
    mockDb.auditLog.create.mockResolvedValue({});
    mockExecuteAICompletion.mockResolvedValue({
      success: true,
      content: JSON.stringify({ email: 'sales@example-software.test', bestChannel: 'email' }),
      provider: 'gemini',
      model: 'gemini-test-model',
      tokensUsed: 80,
      latencyMs: 12,
      retries: 0,
    });
  });

  it('routes extraction through the authenticated lead owner and audits actual provider usage', async () => {
    const { enrichLead } = await import('@/lib/lead-enrichment-service');
    const result = await enrichLead(lead.id, lead.userId);

    expect(result.success).toBe(true);
    expect(result.fieldsUpdated).toContain('email');
    expect(mockExecuteAICompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'system' }),
          expect.objectContaining({ role: 'user' }),
        ]),
      }),
      lead.userId,
      'lead_enrichment_extraction',
    );
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        details: expect.stringContaining('"provider":"gemini"'),
      }),
    }));
    expect(mockDb.aiCostRecord.create).not.toHaveBeenCalled();
  });

  it('does not call either the platform tools or the model when AI consent is absent', async () => {
    mockHasConsent.mockResolvedValue(false);

    const { enrichLead } = await import('@/lib/lead-enrichment-service');
    const result = await enrichLead(lead.id, lead.userId);

    expect(result.success).toBe(false);
    expect(mockZaiCreate).not.toHaveBeenCalled();
    expect(mockExecuteAICompletion).not.toHaveBeenCalled();
  });
});
