// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Opportunity Report Quality (Mandate §12)
//
// Covers the evidence-quality boundary of the STEP 3b opportunity
// strategy report:
//   - the five-section structure (verified facts / source-derived
//     observations / AI inferences / recommendations / unknowns)
//   - source attribution + traceability on every section entry
//   - data freshness (measured sources, capture timestamp, honest note)
//   - failed-source safety (a failed/absent source is recorded as
//     failed, never silently treated as "verified absent")
//   - unsupported-claim detection (guaranteed outcomes, invented
//     percentages/currency, unattributed observations, offers outside
//     the user's list, invented decision-makers)
//   - missing-data handling + quality verdicts (never inflated)
//   - reportQuality is attached by the strategy engine (both the AI
//     path and the deterministic fallback) so it persists with the
//     report and survives regeneration
// Pure-function tests — no DB, no network, no AI.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({
  calls: [] as Array<{ action: string }>,
  nextResult: null as null | { success: boolean; provider: string; content?: string; error?: string },
}));

vi.mock('@/lib/ai/ai-provider', () => ({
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

import {
  buildOpportunityReportQuality,
  detectUnsupportedOpportunityClaims,
  statementCitesASource,
  REPORT_QUALITY_DISCLOSURE,
} from '@/lib/prospecting/report-quality';
import { runStepStrategy, fallbackStrategy } from '@/lib/prospecting/strategy';
import type { LeadContext } from '@/lib/prospecting/pipeline-steps';
import type {
  LeadOpportunity,
  PipelineGaps,
  PipelineMatch,
  PipelineResearch,
  PipelineStrategy,
} from '@/lib/prospecting/types';

// ── Fixtures ─────────────────────────────────────────────────────────

const LEAD: LeadContext = {
  id: 'lead-rq-1',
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
  evidence: [
    {
      kind: 'measured_check',
      claim: 'Website technical analysis measured (overall score 55/100).',
      source: 'website-scorer (deterministic on fetched HTML)',
      observedAt: '2026-02-01T10:00:00.000Z',
    },
    {
      kind: 'rule_check',
      claim: 'Homepage has no booking CTA',
      source: 'website-scorer',
      url: 'https://example.test',
      observedAt: '2026-02-01T10:00:00.000Z',
    },
    {
      kind: 'fetched_page',
      claim: 'Homepage fetched.',
      source: 'website-fetch',
      url: 'https://example.test',
      observedAt: '2026-02-01T10:00:00.000Z',
    },
  ],
  capturedAt: '2026-02-01T10:00:00.000Z',
  dataSources: { websiteFetched: true, pagesFetched: ['https://example.test'], webSearchUsed: true, websiteScore: 55 },
};

const GAPS: PipelineGaps = {
  overallDigitalHealthScore: 55,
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

function strategyFixture(overrides: Partial<PipelineStrategy> = {}): PipelineStrategy {
  return {
    howWeCanHelpSummary:
      'The strongest identified opportunity is: Add online booking. The evidence is: Homepage has no booking CTA (measured site audit).',
    opportunities: [
      {
        title: 'Add online booking',
        category: 'website',
        observed: ['Homepage has no booking CTA (measured site audit)'],
        inferred: ['Evening bookings go to aggregators'],
        potentialSolution: 'Booking-enabled rebuild',
        expectedImpact: ['May recover direct bookings'],
        relevantService: 'Website Redesign & Booking Setup',
        confidence: 'high',
        outreachSuitability: 'high',
      },
    ],
    serviceMapping: {
      primaryService: 'Website Redesign & Booking Setup',
      secondaryServices: [],
      reason: 'Direct scope match.',
      confidence: 'high',
    },
    prioritization: {
      primary: 'Add online booking',
      whyPrimary: 'Strongest measured evidence.',
      secondary: [],
      doNotPitch: [],
    },
    decisionMaker: {
      name: 'Meera',
      role: 'Owner',
      whyThisPerson: 'Owner decides tooling.',
      relevanceToOpportunity: 'Owns the budget.',
      recommendedConversation: 'Talk booking evidence.',
    },
    angles: {
      primaryAngle: 'revenue',
      whyThisAngle: 'Measured booking gap costs revenue.',
      angles: [{ type: 'revenue', statement: 'Recover lost bookings.' }],
    },
    qualification: {
      outreachPotential: 'HIGH',
      disqualifiers: [],
      researchComplete: true,
      insufficientData: false,
    },
    strategyVersion: 2,
    ...overrides,
  };
}

beforeEach(() => {
  ai.calls.length = 0;
  ai.nextResult = null;
});

// ── Section structure ───────────────────────────────────────────────

describe('buildOpportunityReportQuality — five-section structure', () => {
  it('separates verified facts, source-derived observations, AI inferences, recommendations, and unknowns', () => {
    const quality = buildOpportunityReportQuality({
      research: RESEARCH,
      gaps: GAPS,
      strategy: strategyFixture(),
      offerLabels: new Set(['Website Redesign & Booking Setup']),
      contactHints: { ownerName: 'Meera', bestContactPersonHint: null },
    });

    const sections = quality.sections;
    // Verified facts: measured website score + deterministic gap rules.
    expect(sections.verifiedFacts.length).toBeGreaterThan(0);
    expect(sections.verifiedFacts.every((f) => f.source.includes('website-scorer') || f.source.includes('gap detection'))).toBe(true);
    // Source-derived observations: the observed[] claims with attribution.
    expect(sections.sourceDerivedObservations).toHaveLength(1);
    expect(sections.sourceDerivedObservations[0].statement).toContain('booking CTA');
    expect(sections.sourceDerivedObservations[0].source).toBeTruthy();
    // AI inferences: inferred + expectedImpact, labeled as NOT measured.
    expect(sections.aiInferences.length).toBe(2);
    expect(sections.aiInferences.every((i) => i.derivedFrom.includes('NOT a measured outcome') || i.derivedFrom.includes('inferred from'))).toBe(true);
    // Recommendations: prioritization + angle + service mapping + qualification.
    expect(sections.recommendations.map((r) => r.kind).sort()).toEqual([
      'angle',
      'prioritization',
      'qualification',
      'service_mapping',
    ]);
    // Unknowns: revenueEstimate is unknown → present.
    expect(sections.unknowns.some((u) => u.field === 'revenueEstimate')).toBe(true);
  });

  it('attributes observed claims to recorded research evidence (traceability)', () => {
    const quality = buildOpportunityReportQuality({
      research: RESEARCH,
      gaps: GAPS,
      strategy: strategyFixture(),
    });

    expect(quality.sections.sourceDerivedObservations[0].source).toContain('rule_check: website-scorer');
    expect(quality.sections.sourceDerivedObservations[0].url).toBe('https://example.test');
  });

  it('flags observed claims that have no recorded evidence and no source citation', () => {
    const strategy = strategyFixture({
      opportunities: [
        {
          title: 'Their competitors overtake them',
          category: 'growth',
          observed: ['They are losing to competitors everywhere'],
          inferred: [],
          potentialSolution: 'x',
          expectedImpact: [],
          relevantService: 'none',
          confidence: 'low',
          outreachSuitability: 'low',
        },
      ],
    });

    const quality = buildOpportunityReportQuality({ research: RESEARCH, gaps: GAPS, strategy });

    expect(quality.unsupportedClaims).toContainEqual(
      expect.objectContaining({
        reason: expect.stringContaining('no recorded research evidence'),
        severity: 'warning',
      })
    );
    expect(quality.sections.sourceDerivedObservations[0].source).toContain('unattributed');
  });
});

// ── Unsupported-claim detection ─────────────────────────────────────

describe('detectUnsupportedOpportunityClaims — unsupported-claim detection', () => {
  const base: LeadOpportunity = {
    title: 'Add online booking',
    category: 'website',
    observed: ['Homepage has no booking CTA (measured site audit)'],
    inferred: ['Evening bookings go to aggregators'],
    potentialSolution: 'Booking-enabled rebuild',
    expectedImpact: ['May recover direct bookings'],
    relevantService: 'Website Redesign & Booking Setup',
    confidence: 'high',
    outreachSuitability: 'high',
  };
  const offers = new Set(['Website Redesign & Booking Setup']);

  it('passes a clean, evidence-backed opportunity', () => {
    expect(detectUnsupportedOpportunityClaims(base, offers)).toEqual([]);
  });

  it('BLOCKS guaranteed-outcome language', () => {
    const flags = detectUnsupportedOpportunityClaims(
      { ...base, expectedImpact: ['Will increase revenue by a guaranteed margin'] },
      offers
    );
    expect(flags.some((f) => f.severity === 'blocking' && f.reason.includes('Guaranteed-outcome'))).toBe(true);
  });

  it('BLOCKS invented percentages in impact statements', () => {
    const flags = detectUnsupportedOpportunityClaims(
      { ...base, expectedImpact: ['Could boost bookings by 35%'] },
      offers
    );
    expect(flags.some((f) => f.severity === 'blocking' && f.reason.includes('percentage'))).toBe(true);
  });

  it('BLOCKS currency-quantified impact with no measured source', () => {
    const flags = detectUnsupportedOpportunityClaims(
      { ...base, expectedImpact: ['Will save $10,000 per month'] },
      offers
    );
    expect(flags.some((f) => f.severity === 'blocking' && f.reason.includes('Currency-quantified'))).toBe(true);
  });

  it('warns on inference-only opportunities (no observed facts)', () => {
    const flags = detectUnsupportedOpportunityClaims(
      { ...base, observed: [], inferred: ['They probably need help'] },
      offers
    );
    expect(flags.some((f) => f.severity === 'warning' && f.reason.includes('Inference-only'))).toBe(true);
  });

  it('warns when the referenced service is not in the user\u2019s offer list', () => {
    const flags = detectUnsupportedOpportunityClaims(
      { ...base, relevantService: 'Some service we do not sell' },
      offers
    );
    expect(flags.some((f) => f.severity === 'warning' && f.reason.includes('offer list'))).toBe(true);
  });

  it('statementCitesASource accepts self-cited and evidence-backed statements only', () => {
    const recorded = [{ claim: 'Homepage has no booking CTA' }];
    expect(statementCitesASource('Homepage has no booking CTA (measured site audit)', recorded)).toBe(true);
    expect(statementCitesASource('found on their site: no booking CTA', [])).toBe(true);
    expect(statementCitesASource('They hate technology', [])).toBe(false);
  });
});

// ── Freshness + failed-source safety ────────────────────────────────

describe('data freshness + failed-source safety', () => {
  it('records measured sources with their capture timestamp and an honest freshness note', () => {
    const quality = buildOpportunityReportQuality({
      research: RESEARCH,
      gaps: GAPS,
      strategy: strategyFixture(),
    });

    expect(quality.dataFreshness.measuredAt).toBe('2026-02-01T10:00:00.000Z');
    expect(quality.dataFreshness.assessedAt).toBeTruthy();
    expect(quality.dataFreshness.note).toContain('re-run the pipeline');
    const site = quality.dataFreshness.sources.find((s) => s.kind === 'company_website');
    expect(site?.status).toBe('measured');
    expect(site?.detail).toContain('55/100');
  });

  it('records a FAILED website source as failed — never as verified-absent', () => {
    const failedResearch: PipelineResearch = {
      ...RESEARCH,
      dataSources: { websiteFetched: false, pagesFetched: [], webSearchUsed: false, websiteScore: null },
    };
    const quality = buildOpportunityReportQuality({
      research: failedResearch,
      gaps: GAPS,
      strategy: strategyFixture(),
    });

    const site = quality.dataFreshness.sources.find((s) => s.kind === 'company_website');
    expect(site?.status).toBe('failed');
    expect(site?.detail).toContain('NOT verified absent');
    const search = quality.dataFreshness.sources.find((s) => s.kind === 'web_search');
    expect(search?.status).toBe('failed');
    expect(search?.detail).toContain('not evidence of absence');
  });

  it('records an absent website as absent (no site on record)', () => {
    const noSite: PipelineResearch = {
      ...RESEARCH,
      dataSources: { websiteFetched: false, pagesFetched: [], webSearchUsed: false, websiteScore: 0 },
    };
    const quality = buildOpportunityReportQuality({
      research: noSite,
      gaps: GAPS,
      strategy: strategyFixture(),
    });

    const site = quality.dataFreshness.sources.find((s) => s.kind === 'company_website');
    expect(site?.status).toBe('absent');
  });
});

// ── Verdicts + unknowns ────────────────────────────────────────────

describe('quality verdicts and missing-data handling', () => {
  it('insufficient-data strategies get the insufficient verdict', () => {
    const strategy = strategyFixture({
      opportunities: [],
      qualification: {
        outreachPotential: 'LOW',
        disqualifiers: ['Neither the website nor web search returned usable data'],
        researchComplete: false,
        insufficientData: true,
      },
    });
    const quality = buildOpportunityReportQuality({ research: RESEARCH, gaps: GAPS, strategy });

    expect(quality.qualityVerdict).toBe('insufficient');
    expect(quality.sections.unknowns.some((u) => u.note.includes('Insufficient research data'))).toBe(true);
  });

  it('blocking claims downgrade the verdict to partial — never evidence_supported', () => {
    const strategy = strategyFixture({
      opportunities: [
        {
          ...strategyFixture().opportunities[0],
          expectedImpact: ['Will increase revenue 40%'],
        },
      ],
    });
    const quality = buildOpportunityReportQuality({ research: RESEARCH, gaps: GAPS, strategy });

    expect(quality.qualityVerdict).toBe('partial');
    expect(quality.unsupportedClaims.some((c) => c.severity === 'blocking')).toBe(true);
  });

  it('a clean evidence-backed report is evidence_supported and carries the disclosure', () => {
    const quality = buildOpportunityReportQuality({
      research: RESEARCH,
      gaps: GAPS,
      strategy: strategyFixture(),
      offerLabels: new Set(['Website Redesign & Booking Setup']),
      contactHints: { ownerName: 'Meera', bestContactPersonHint: null },
    });

    expect(quality.qualityVerdict).toBe('evidence_supported');
    expect(quality.disclosure).toBe(REPORT_QUALITY_DISCLOSURE);
  });

  it('flags a decision-maker who is not among the contact hints as an unknown to verify', () => {
    const strategy = strategyFixture({
      decisionMaker: { ...strategyFixture().decisionMaker, name: 'Invented Person' },
    });
    const quality = buildOpportunityReportQuality({
      research: RESEARCH,
      gaps: GAPS,
      strategy,
      contactHints: { ownerName: 'Meera', bestContactPersonHint: null },
    });

    expect(quality.sections.unknowns.some((u) => u.field === 'decisionMaker' && u.note.includes('verify'))).toBe(true);
  });
});

// ── Strategy-engine wiring (persistence + regeneration) ─────────────

describe('the strategy engine attaches reportQuality (persists with the report)', () => {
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

  it('the AI path attaches a reportQuality assessment', async () => {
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
            expectedImpact: ['May recover direct bookings'],
            relevantService: 'Website Redesign & Booking Setup',
            confidence: 'high',
            outreachSuitability: 'high',
          },
        ],
        serviceMapping: {
          primaryService: 'Website Redesign & Booking Setup',
          secondaryServices: [],
          reason: 'Direct scope match.',
          confidence: 'high',
        },
        prioritization: {
          primary: 'Add online booking',
          whyPrimary: 'Measured gap, strong fit.',
          secondary: [],
          doNotPitch: [],
        },
        angles: {
          primaryAngle: 'revenue',
          whyThisAngle: 'Booking gap costs revenue.',
          angles: [{ type: 'revenue', statement: 'Recover lost bookings.' }],
        },
        decisionMaker: {
          name: 'Meera',
          role: 'Owner',
          whyThisPerson: 'Owner decides tooling.',
          relevanceToOpportunity: 'Owns the budget.',
          recommendedConversation: 'Talk booking evidence.',
        },
      }),
    };

    const result = await runStepStrategy(LEAD, RESEARCH, GAPS, MATCH, 'user-1');

    expect(result.reportQuality).toBeDefined();
    expect(result.reportQuality!.sections.sourceDerivedObservations.length).toBeGreaterThan(0);
    expect(result.reportQuality!.qualityVerdict).toBe('evidence_supported');
    // Serializable into the persisted strategy JSON column.
    expect(() => JSON.stringify(result.reportQuality)).not.toThrow();
  });

  it('the deterministic fallback also carries reportQuality', () => {
    const result = fallbackStrategy(LEAD, RESEARCH, GAPS, MATCH);

    expect(result.reportQuality).toBeDefined();
    expect(result.reportQuality!.sections.verifiedFacts.length).toBeGreaterThan(0);
    expect(result.reportQuality!.dataFreshness.measuredAt).toBe(RESEARCH.capturedAt ?? null);
  });

  it('regenerating produces a fresh assessment timestamp (no stale reuse)', () => {
    const first = fallbackStrategy(LEAD, RESEARCH, GAPS, MATCH);
    const second = fallbackStrategy(LEAD, RESEARCH, GAPS, MATCH);

    expect(new Date(second.reportQuality!.assessedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(first.reportQuality!.assessedAt).getTime()
    );
  });
});
