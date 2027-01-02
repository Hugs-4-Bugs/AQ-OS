import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  leadAnalysisFindUnique: vi.fn(),
  resolveLeadForExecution: vi.fn(),
  executeAICompletion: vi.fn(),
  getPrompt: vi.fn(),
  sanitizePromptInput: vi.fn((value: string) => value),
  logAnalysisGenerated: vi.fn(),
  logAIAudit: vi.fn(),
  deductCredits: vi.fn(),
  checkCreditSufficiency: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    leadAnalysis: {
      findUnique: state.leadAnalysisFindUnique,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: state.resolveLeadForExecution,
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: state.executeAICompletion,
  AI_CONFIG: { analysisCacheHours: 24 },
}));

vi.mock('@/lib/ai/prompt-manager', () => ({
  getPrompt: state.getPrompt,
  sanitizePromptInput: state.sanitizePromptInput,
}));

vi.mock('@/lib/ai/ai-audit', () => ({
  logAnalysisGenerated: state.logAnalysisGenerated,
  logAIAudit: state.logAIAudit,
}));

vi.mock('@/lib/credit-service', () => ({
  deductCredits: state.deductCredits,
  checkCreditSufficiency: state.checkCreditSufficiency,
}));

import { analyzeLead } from '@/lib/ai/lead-analysis-engine';

const freshCachedAnalysis = {
  updatedAt: new Date(),
  replyScore: 82,
  dealConversionScore: 74,
  urgencyScore: 88,
  revenuePotentialScore: 70,
  closingStrategy: 'Use a concise, evidence-led approach.',
  recommendedServices: JSON.stringify(['website redesign']),
  weaknesses: JSON.stringify(['outdated website']),
  digitalMaturityScore: 75,
  estimatedDealValueUsd: '$12,000',
  bestContactTime: 'Morning',
  analysisVersion: 3,
};

describe('lead analysis cache tenant authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.leadAnalysisFindUnique.mockResolvedValue(freshCachedAnalysis);
    state.resolveLeadForExecution.mockResolvedValue({
      ok: true,
      lead: {
        id: 'lead-a',
        userId: 'owner-a',
        orgId: null,
        isActive: true,
        deletedAt: null,
      },
    });
  });

  it('denies a foreign tenant before looking up or returning a fresh cached analysis', async () => {
    state.resolveLeadForExecution.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });

    const result = await analyzeLead({
      leadId: 'lead-owned-by-another-tenant',
      userId: 'tenant-b',
      force: false,
    });

    expect(state.resolveLeadForExecution).toHaveBeenCalledWith(
      'tenant-b',
      'lead-owned-by-another-tenant',
    );
    expect(state.leadAnalysisFindUnique).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      error: 'Lead not found',
    });
    expect(state.executeAICompletion).not.toHaveBeenCalled();
    expect(state.deductCredits).not.toHaveBeenCalled();
  });

  it('preserves the authorized owner fast path for a fresh cached analysis', async () => {
    const result = await analyzeLead({
      leadId: 'lead-a',
      userId: 'owner-a',
      force: false,
    });

    expect(state.resolveLeadForExecution).toHaveBeenCalledWith('owner-a', 'lead-a');
    expect(state.leadAnalysisFindUnique).toHaveBeenCalledWith({
      where: { leadId: 'lead-a' },
    });
    expect(
      state.resolveLeadForExecution.mock.invocationCallOrder[0],
    ).toBeLessThan(state.leadAnalysisFindUnique.mock.invocationCallOrder[0]);
    expect(result.success).toBe(true);
    expect(result.analysis).toMatchObject({
      leadScore: 82,
      opportunityScore: 74,
      outreachStrategy: 'Use a concise, evidence-led approach.',
      aiProvider: 'cached',
      analysisVersion: 3,
    });
    expect(result.creditsDeducted).toBe(0);
    expect(state.executeAICompletion).not.toHaveBeenCalled();
    expect(state.deductCredits).not.toHaveBeenCalled();
  });
});
