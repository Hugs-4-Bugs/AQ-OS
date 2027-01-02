// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Lead analysis 4-dimension scoring coverage-gap tests
// NEW-01 / EXP-01.4 (issues #220, #222)
//
// Issue #220 requires the Score stage to produce ALL FOUR explainable
// prioritization dimensions — reply potential, deal conversion, urgency,
// revenue potential — and to never present them as guaranteed
// predictions. The 12-stage E2E covers this against the real DB, and
// tests/unit/lead-analysis-tenant-isolation.test.ts covers only the
// cached/tenant path. These unit tests pin the fresh-AI-path contract:
//
//   • the AI's leadScore/opportunityScore/outreachPriority/
//     purchaseProbability map onto the four persisted dimensions
//     (replyScore / dealConversionScore / urgencyScore /
//     revenuePotentialScore) on BOTH the LeadAnalysis row and the Lead
//     row (identity invariant: same values carried forward);
//   • every dimension is explainable — scoreExplanations (the AI's
//     recommendations) persist alongside the numbers;
//   • a LeadScore audit row is written per dimension type;
//   • out-of-range AI scores are clamped (0-100), invalid priority maps
//     to the medium bucket;
//   • a failed AI pass refunds the 5 credits (billing integrity) and
//     persists NOTHING (no half-written analysis).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  analysisCreated: [] as Array<Record<string, unknown>>,
  analysisUpdated: [] as Array<Record<string, unknown>>,
  leadUpdates: [] as Array<Record<string, unknown>>,
  scoreRows: [] as Array<Record<string, unknown>>,
  refunds: [] as Array<Record<string, unknown>>,
  aiResponse: null as null | { success: boolean; provider: string; content?: string; error?: string },
}));

vi.mock('@/lib/db', () => ({
  db: {
    leadAnalysis: {
      findUnique: vi.fn(async () => null), // no cached analysis → fresh AI path
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.analysisCreated.push(data);
        return data;
      }),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.analysisUpdated.push(data);
        return data;
      }),
    },
    lead: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.leadUpdates.push(data);
        return data;
      }),
    },
    leadScore: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.scoreRows.push(data);
        return data;
      }),
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: vi.fn(async () => ({
    ok: true,
    lead: {
      id: 'lead-score-1',
      userId: 'user-score-1',
      orgId: null,
      isActive: true,
      deletedAt: null,
      businessName: 'Cavalier Restaurant',
      website: 'https://cavalier.example',
      niche: 'Restaurant',
      city: 'Pune',
      country: 'India',
      stage: 'contacted',
      replyScore: 10,
      conversionScore: 10,
      urgencyScore: 10,
      revenuePotentialScore: 10,
      tags: '[]',
    },
  })),
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  AI_CONFIG: { analysisCacheHours: 24 },
  executeAICompletion: vi.fn(async () => state.aiResponse),
}));

vi.mock('@/lib/ai/prompt-manager', () => ({
  getPrompt: vi.fn(async () => ({ content: 'system prompt' })),
  sanitizePromptInput: vi.fn((v: string) => v),
}));

vi.mock('@/lib/ai/ai-audit', () => ({
  logAnalysisGenerated: vi.fn(async () => {}),
  logAIAudit: vi.fn(async () => {}),
}));

vi.mock('@/lib/credit-service', () => ({
  CREDIT_COSTS: {},
  deductCredits: vi.fn(async () => ({ success: true, newBalance: 45 })),
  checkCreditSufficiency: vi.fn(async () => ({ sufficient: true, balance: 50 })),
  refundCredits: vi.fn(async (args: Record<string, unknown>) => {
    state.refunds.push(args);
    return { success: true };
  }),
}));

import { analyzeLead } from '@/lib/ai/lead-analysis-engine';

function aiSuccess(payload: Record<string, unknown>) {
  state.aiResponse = { success: true, provider: 'z-ai', content: JSON.stringify(payload) };
}

beforeEach(() => {
  state.analysisCreated.length = 0;
  state.analysisUpdated.length = 0;
  state.leadUpdates.length = 0;
  state.scoreRows.length = 0;
  state.refunds.length = 0;
  state.aiResponse = null;
});

describe('analyzeLead — all four explainable dimensions persist (#220)', () => {
  it('maps the AI output onto the four dimensions on BOTH LeadAnalysis and Lead, with explanations', async () => {
    aiSuccess({
      leadScore: 72,            // → reply potential
      opportunityScore: 65,     // → deal conversion
      purchaseProbability: 58, // → revenue potential
      outreachPriority: 'high', // → urgency bucket 70
      strengths: ['Strong local reviews'],
      weaknesses: ['No online booking'],
      websiteAnalysis: { quality: 'good', issues: [], recommendations: [] },
      techAnalysis: { stack: [], maturity: 'basic', gaps: [] },
      recommendations: ['Lead with booking conversion', 'Keep the pitch short'],
      estimatedDealSize: '$2k-5k',
      bestApproach: 'Short direct email',
      keyPainPoints: ['Lost direct bookings'],
    });

    const result = await analyzeLead({ leadId: 'lead-score-1', userId: 'user-score-1' });
    expect(result.success).toBe(true);
    expect(result.creditsDeducted).toBe(5);

    // LeadAnalysis row: the four dimensions + the explanations.
    expect(state.analysisCreated).toHaveLength(1);
    const analysis = state.analysisCreated[0];
    expect(analysis.replyScore).toBe(72);              // reply potential
    expect(analysis.dealConversionScore).toBe(65);    // deal conversion
    expect(analysis.urgencyScore).toBe(70);           // 'high' bucket
    expect(analysis.revenuePotentialScore).toBe(58);  // revenue potential
    const explanations = JSON.parse(analysis.scoreExplanations as string);
    expect(explanations).toEqual(['Lead with booking conversion', 'Keep the pitch short']);

    // The SAME four values carry onto the Lead row (cross-stage identity).
    expect(state.leadUpdates).toHaveLength(1);
    const leadUpdate = state.leadUpdates[0];
    expect(leadUpdate.replyScore).toBe(72);
    expect(leadUpdate.conversionScore).toBe(65);
    expect(leadUpdate.urgencyScore).toBe(70);
    expect(leadUpdate.revenuePotentialScore).toBe(58);

    // One LeadScore audit row per dimension type.
    const scoreTypes = state.scoreRows.map((r) => r.scoreType);
    expect(scoreTypes).toEqual(
      expect.arrayContaining(['reply', 'conversion', 'urgency', 'revenue_potential'])
    );
    for (const row of state.scoreRows) {
      expect(typeof row.explanation).toBe('string'); // explainable, never bare
      expect(row.modelVersion).toBe('z-ai');
    }
  });

  it('clamps out-of-range AI scores to 0-100 and defaults an invalid priority to the medium bucket', async () => {
    aiSuccess({
      leadScore: 150,           // out of range → 100
      opportunityScore: -20,    // out of range → 0
      purchaseProbability: 999,// out of range → 100
      outreachPriority: 'ultra',// invalid → medium bucket 40
      strengths: [], weaknesses: [], recommendations: [],
    });

    const result = await analyzeLead({ leadId: 'lead-score-1', userId: 'user-score-1' });
    expect(result.success).toBe(true);
    const analysis = state.analysisCreated[0];
    expect(analysis.replyScore).toBe(100);
    expect(analysis.dealConversionScore).toBe(0);
    expect(analysis.urgencyScore).toBe(40);  // medium bucket
    expect(analysis.revenuePotentialScore).toBe(100);
  });

  it('a failed AI pass refunds the credits and persists NO analysis (no partial write)', async () => {
    state.aiResponse = {
      success: false,
      provider: 'z-ai',
      error: 'AI processing consent required',
    };

    const result = await analyzeLead({ leadId: 'lead-score-1', userId: 'user-score-1' });
    expect(result.success).toBe(false);
    expect(state.refunds).toEqual([
      expect.objectContaining({ userId: 'user-score-1', amount: 5 }),
    ]);
    expect(state.analysisCreated).toHaveLength(0);
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.scoreRows).toHaveLength(0);
  });
});
