// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — STEP 3b "How We Can Help" strategy engine tests
// NEW-01 §2.3 (issues #207, #219)
//
// The strategy engine (src/lib/prospecting/strategy.ts) was implemented
// per the deep-research spec but never wired into the pipeline. These
// tests lock down the engine's evidence-discipline guardrails before
// the wiring (pipeline persistence + UI are covered by the 12-stage
// E2E and the status API).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({
  calls: [] as Array<{ action: string }>,
  nextResult: null as null | { success: boolean; provider: string; content?: string; error?: string },
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  // Module-scope AI_CONFIG import used by other prospecting modules.
  AI_CONFIG: {
    defaultTimeout: 30000,
    maxRetries: 2,
    maxTokens: 4096,
    defaultTemperature: 0.7,
    chatMaxMessages: 50,
    chatCreditCost: 1,
    analysisCreditCost: 5,
    analysisCacheHours: 24,
    scoringCreditCost: 3,
    scoringCacheHours: 12,
    outreachCreditCost: 2,
    memoryMaxTokens: 500,
    memoryMaxAgeHours: 72,
    memoryCacheSize: 500,
    promptMaxInputLength: 10000,
  },
  executeAICompletion: vi.fn(async (_req: unknown, _userId: string, action: string) => {
    ai.calls.push({ action });
    if (ai.nextResult) return ai.nextResult;
    throw new Error('AI provider unavailable');
  }),
}));

import { runStepStrategy, fallbackStrategy } from '@/lib/prospecting/strategy';
import type { LeadContext } from '@/lib/prospecting/pipeline-steps';
import type { PipelineGaps, PipelineMatch, PipelineResearch } from '@/lib/prospecting/types';

const LEAD: LeadContext = {
  id: 'lead-strat-1',
  businessName: 'Test Restaurant',
  website: 'https://example.test',
  niche: 'Restaurant',
  city: 'Pune',
  country: 'India',
  email: 'owner@example.test',
  phone: null,
  rating: 4.2,
  reviews: '40',
  ownerName: 'Meera',
  hasWebsite: true,
};

const RESEARCH: PipelineResearch = {
  businessType: 'Independent restaurant',
  whatTheySell: ['Dine-in meals'],
  services: ['Table booking'],
  targetMarket: 'Local families',
  teamSizeEstimate: 'under 15',
  revenueEstimate: 'unknown',
  techStack: [],
  socialPresence: { platforms: [], signals: 'none' },
  reviewsSummary: { averageRating: '4.2', sentiment: 'positive', highlights: [] },
  confidence: 'medium',
  summary: 'Local restaurant with dine-in focus.',
  evidence: [],
  companySummary: { whatTheySell: 'meals', whoTheyServe: 'locals', howTheyMakeMoney: 'dining' },
  businessModel: { type: 'b2c', confidence: 'medium' },
  industry: 'food',
  subIndustry: 'restaurants',
  dataSources: { websiteFetched: true, pagesFetched: ['https://example.test'], webSearchUsed: true, websiteScore: 55 },
};

const GAPS: PipelineGaps = {
  overallDigitalHealthScore: 45,
  gaps: [
    {
      category: 'weak_area',
      gap: 'No online booking on the website',
      evidence: 'Homepage has no booking CTA (measured site audit)',
      severity: 'critical',
      businessImpact: 'Loses evening bookings to aggregators',
    },
  ],
  strengths: [],
};

const MATCH: PipelineMatch = {
  skipped: false,
  matchScore: 78,
  opportunityStatement: 'Booking gap matches the web offer.',
  matches: [
    {
      offerLabel: 'Website Redesign & Booking Setup',
      matchedGaps: ['No online booking on the website'],
      matchStrength: 'strong',
      rationale: 'Direct scope match.',
      angle: 'Recover lost bookings.',
    },
  ],
};

const RESEARCH_NO_DATA: PipelineResearch = {
  ...RESEARCH,
  dataSources: { websiteFetched: false, pagesFetched: [], webSearchUsed: false, websiteScore: 0 },
  confidence: 'low',
};

beforeEach(() => {
  ai.calls.length = 0;
  ai.nextResult = null;
});

describe('runStepStrategy — evidence discipline (NEW-01 §2.3)', () => {
  it('returns the honest insufficient-data result WITHOUT an AI call when no public data exists (§23)', async () => {
    const result = await runStepStrategy(LEAD, RESEARCH_NO_DATA, GAPS, MATCH, 'user-1');
    expect(ai.calls).toHaveLength(0); // no AI call on the insufficient-data path
    expect(result.howWeCanHelpSummary).toContain('Insufficient Research Data');
    expect(result.opportunities).toEqual([]);
    expect(result.serviceMapping).toBeNull();
    expect(result.qualification.insufficientData).toBe(true);
  });

  it('normalizes an evidence-backed AI strategy and keeps guardrails', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({
        opportunities: [
          {
            title: 'Add online booking',
            category: 'website',
            observed: ['Homepage has no booking CTA (measured site audit)'],
            inferred: ['Evening bookings go to aggregators'],
            potentialSolution: 'Booking-enabled rebuild',
            expectedImpact: ['More direct bookings'],
            relevantService: 'Website Redesign & Booking Setup',
            confidence: 'high',
            outreachSuitability: 'high',
          },
          {
            // Zero evidence — must be DISCARDED (no generic AI pitch)
            title: 'Generic branding revamp',
            category: 'growth',
            observed: [],
            inferred: [],
            potentialSolution: 'Rebrand',
            expectedImpact: [],
            relevantService: 'not-a-real-offer',
            confidence: 'low',
            outreachSuitability: 'low',
          },
        ],
        serviceMapping: {
          primaryService: 'Website Redesign & Booking Setup',
          secondaryServices: ['Not In Offers'],
          reason: 'Matches the measured booking gap',
          confidence: 'high',
        },
        prioritization: {
          primary: 'Add online booking',
          whyPrimary: 'Strongest measured evidence',
          secondary: [],
          doNotPitch: ['Social media management'],
        },
        angles: {
          primaryAngle: 'efficiency',
          whyThisAngle: 'Measured booking gap',
          angles: [{ type: 'efficiency', statement: 'Recover lost direct bookings.' }],
        },
        decisionMaker: {
          name: 'Meera',
          role: 'Owner',
          whyThisPerson: 'Owner decides tooling',
          relevanceToOpportunity: 'Owns the budget',
          recommendedConversation: 'Show lost evening bookings.',
        },
      }),
    };

    const result = await runStepStrategy(LEAD, RESEARCH, GAPS, MATCH, 'user-1');

    expect(ai.calls).toEqual([{ action: 'prospect_pipeline_strategy' }]);
    // Evidence-discipline: the zero-evidence opportunity was discarded.
    expect(result.opportunities.map((o) => o.title)).toEqual(['Add online booking']);
    // relevantService outside the user's real offers is normalized to 'none'.
    const kept = result.opportunities[0];
    expect(kept.observed).toContain('Homepage has no booking CTA (measured site audit)');
    expect(kept.relevantService).toBe('Website Redesign & Booking Setup');
    // Secondary services not in the offer list are dropped.
    expect(result.serviceMapping?.secondaryServices).toEqual([]);
    expect(result.prioritization?.primary).toBe('Add online booking');
    expect(result.prioritization?.doNotPitch).toContain('Social media management');
    expect(result.angles?.primaryAngle).toBe('efficiency');
    expect(result.decisionMaker.name).toBe('Meera');
    expect(result.howWeCanHelpSummary).toContain('Add online booking');
    expect(result.strategyVersion).toBe(2);
  });

  it('falls back to the deterministic gap-grounded strategy when the AI pass fails', async () => {
    ai.nextResult = { success: false, provider: 'mock', error: 'consent required' };
    const result = await runStepStrategy(LEAD, RESEARCH, GAPS, MATCH, 'user-1');
    expect(result.opportunities.length).toBeGreaterThan(0);
    for (const o of result.opportunities) {
      expect(o.observed.length + o.inferred.length).toBeGreaterThan(0); // still evidence-backed
    }
    expect(result.strategyVersion).toBe(2);
  });

  it('derives a valid prioritization when the AI omits or misnames the primary', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({
        opportunities: [
          {
            title: 'Add online booking',
            category: 'website',
            observed: ['no booking CTA'],
            inferred: [],
            potentialSolution: 'x',
            expectedImpact: ['y'],
            relevantService: 'none',
            confidence: 'medium',
            outreachSuitability: 'medium',
          },
        ],
        prioritization: { primary: 'A Title The AI Never Returned', whyPrimary: 'x', secondary: [], doNotPitch: [] },
      }),
    };
    const result = await runStepStrategy(LEAD, RESEARCH, GAPS, MATCH, 'user-1');
    // Guardrail: primary must exist among the opportunities — falls back to the first.
    expect(result.prioritization?.primary).toBe('Add online booking');
  });
});

describe('fallbackStrategy — deterministic report', () => {
  it('builds opportunities strictly from the measured gaps', () => {
    const result = fallbackStrategy(LEAD, RESEARCH, GAPS, MATCH);
    expect(result.opportunities.length).toBe(1);
    expect(result.opportunities[0].title).toBe('No online booking on the website');
    expect(result.opportunities[0].observed).toContain(
      'Homepage has no booking CTA (measured site audit)'
    );
    expect(result.opportunities[0].inferred).toContain('Loses evening bookings to aggregators');
    expect(result.serviceMapping?.primaryService).toBe('Website Redesign & Booking Setup');
  });
});
