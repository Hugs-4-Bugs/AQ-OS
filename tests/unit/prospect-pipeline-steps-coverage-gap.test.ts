// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Prospecting pipeline STEP coverage-gap tests
// NEW-01 / EXP-01.4 (issues #219, #220)
//
// The 12-stage E2E covers the prospecting pipeline steps end-to-end with a
// mocked AI provider, but the individual step functions had no unit-level
// contract tests of their own. These tests pin the step behaviours the
// issues require at the unit boundary:
//
//   #219 — evidence-backed gap detection:
//     • buildRuleGaps derives DETERMINISTIC, evidence-cited gaps from the
//       measured WebsiteScore (no AI involved) and reports strengths.
//     • runStepGaps merges AI gaps with rule gaps and DEDUPES any AI gap
//       that repeats a measured one (case-insensitive containment).
//     • runStepResearch keeps the honest fallback when the AI answer is
//       unparseable: "unknown" fields, never invented facts, and the
//       dataSources provenance block measured SERVER-SIDE (never taken
//       from the AI response).
//     • runStepMatch reports an honest skip (with actionable reason) when
//       no offer profile is configured, and an honest no-fit instead of an
//       invented match when the AI finds none.
//
//   #220 — personalized outreach honesty:
//     • runStepPitch's deterministic fallback marks its projection as an
//       estimate ("estimate, results vary") — scores/projections are never
//       presented as guaranteed predictions.
//     • runStepEmail's fallback is research-grounded: it names the
//       business and cites the #1 measured gap.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({
  calls: [] as Array<{ action: string; system: string }>,
  nextResult: null as null | { success: boolean; provider: string; content?: string; error?: string },
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(
    async (
      req: { messages: Array<{ role: string; content: string }> },
      _userId: string,
      action: string
    ) => {
      ai.calls.push({ action, system: req.messages[0]?.content ?? '' });
      if (ai.nextResult) return ai.nextResult;
      throw new Error('AI provider unavailable');
    }
  ),
}));

// The real scorer/site-fetch/web-search hit the network — boundary-mock
// them (same convention as tests/unit/analyze-website-honesty.test.ts).
vi.mock('@/lib/lead-discovery/website-scorer', () => ({
  analyzeWebsite: vi.fn(async () => null),
}));

vi.mock('@/lib/prospecting/website-fetch', () => ({
  fetchSiteBundle: vi.fn(async () => ({ homepage: null, subPages: [] })),
  buildSiteTextBundle: vi.fn(() => ''),
  normalizeUrl: vi.fn((u: string | null | undefined) => (u ? u : null)),
}));

vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn(async () => ({
      functions: { invoke: vi.fn(async () => []) },
    })),
  },
}));

vi.mock('@/lib/personal-context', () => ({
  loadPersonalContextForAi: vi.fn(async () => ({ block: null })),
}));

import {
  buildRuleGaps,
  runStepEmail,
  runStepGaps,
  runStepMatch,
  runStepPitch,
  runStepResearch,
  type LeadContext,
} from '@/lib/prospecting/pipeline-steps';
import type {
  PipelineGaps,
  PipelineMatch,
  PipelineResearch,
} from '@/lib/prospecting/types';
import type { WebsiteScore } from '@/lib/lead-discovery/website-scorer';

const LEAD: LeadContext = {
  id: 'lead-steps-1',
  businessName: 'Cavalier Restaurant',
  website: 'https://cavalier.example',
  niche: 'Restaurant',
  city: 'Pune',
  country: 'India',
  email: 'owner@cavalier.example',
  phone: null,
  rating: 4.2,
  reviews: '40',
  ownerName: 'Meera',
  hasWebsite: true,
};

function score(over: Partial<WebsiteScore> = {}): WebsiteScore {
  return {
    overallScore: 40,
    hasWebsite: true,
    isMobile: false,
    hasSSL: false,
    loadSpeed: 'slow',
    hasContactInfo: false,
    hasSocialLinks: false,
    hasOnlineBooking: false,
    techStack: [],
    designAge: 'outdated',
    seoScore: 30,
    gaps: [],
    opportunityStatement: '',
    ...over,
  };
}

beforeEach(() => {
  ai.calls.length = 0;
  ai.nextResult = null;
});

// ── #219 — STEP 2 gap detection ────────────────────────────────────

describe('buildRuleGaps — deterministic evidence-backed gaps (#219)', () => {
  it('derives every gap from MEASURED WebsiteScore signals, each with cited evidence', () => {
    const { gaps, strengths } = buildRuleGaps(score(), LEAD);

    expect(gaps.length).toBeGreaterThan(3);
    for (const g of gaps) {
      expect(typeof g.gap).toBe('string');
      expect(g.gap.length).toBeGreaterThan(0);
      expect(g.evidence.length).toBeGreaterThan(10); // evidence is REQUIRED
      expect(['critical', 'moderate', 'minor']).toContain(g.severity);
      expect(typeof g.businessImpact).toBe('string');
    }
    const gapText = gaps.map((g) => g.gap).join(' | ');
    expect(gapText).toContain('SSL'); // measured hasSSL=false
    expect(gapText).toContain('mobile'); // measured isMobile=false
    expect(gapText).toContain('SEO'); // measured seoScore=30
    expect(gapText).toContain('booking'); // measured hasOnlineBooking=false
    expect(strengths).toEqual([]); // nothing measured as a strength
  });

  it('reports measured strengths for a healthy site and no invented gaps', () => {
    const { gaps, strengths } = buildRuleGaps(
      score({
        overallScore: 85,
        isMobile: true,
        hasSSL: true,
        loadSpeed: 'fast',
        designAge: 'modern',
        seoScore: 80,
        hasContactInfo: true,
        hasSocialLinks: true,
        hasOnlineBooking: true,
      }),
      LEAD
    );
    expect(gaps).toEqual([]);
    expect(strengths.join(' | ')).toContain('HTTPS');
    expect(strengths.join(' | ')).toContain('Mobile-responsive');
    expect(strengths.join(' | ')).toContain('SEO');
  });

  it('a lead with no website gets the critical no-website gap with evidence', () => {
    const { gaps } = buildRuleGaps(null, { ...LEAD, website: null });
    expect(gaps).toHaveLength(1);
    expect(gaps[0].severity).toBe('critical');
    expect(gaps[0].gap).toContain('No website');
    expect(gaps[0].evidence.length).toBeGreaterThan(10);
  });
});

describe('runStepGaps — AI gaps merge with dedup (#219)', () => {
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
    summary: 'Local restaurant.',
    evidence: [],
    dataSources: { websiteFetched: true, pagesFetched: [], webSearchUsed: false, websiteScore: 40 },
  };

  it('discards AI gaps that repeat a measured rule gap (containment, case-insensitive)', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({
        gaps: [
          // duplicates the measured "No SSL certificate (HTTPS)" rule gap
          { category: 'website_quality', gap: 'no ssl certificate', evidence: 'repeated', severity: 'critical', businessImpact: 'x' },
          // a genuinely additional AI gap — must be kept
          { category: 'weak_area', gap: 'No email capture for the newsletter', evidence: 'No signup form found in the fetched pages', severity: 'moderate', businessImpact: 'y' },
        ],
      }),
    };

    const result = await runStepGaps(LEAD, RESEARCH, score(), '', 'user-1');

    expect(result.gaps.map((g) => g.gap)).not.toContain('no ssl certificate');
    expect(result.gaps.map((g) => g.gap)).toContain('No email capture for the newsletter');
    // The measured rule gap survives the merge.
    expect(result.gaps.some((g) => g.gap.includes('SSL'))).toBe(true);
    // The measured health score is carried through.
    expect(result.overallDigitalHealthScore).toBe(40);
  });

  it('AI gaps without a gap string are dropped; gaps sort critical-first', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({
        gaps: [
          { category: 'weak_area', gap: 'Minor trust signals', evidence: 'no testimonials found', severity: 'minor', businessImpact: 'x' },
          { gap: '', evidence: 'empty gap text', severity: 'critical', businessImpact: 'y' },
        ],
      }),
    };
    const result = await runStepGaps(LEAD, RESEARCH, score(), '', 'user-1');
    expect(result.gaps.some((g) => g.gap === '')).toBe(false);
    const severities = result.gaps.map((g) => g.severity);
    const sorted = [...severities].sort(
      (a, b) => ({ critical: 0, moderate: 1, minor: 2 })[a] - ({ critical: 0, moderate: 1, minor: 2 })[b]
    );
    expect(severities).toEqual(sorted);
  });
});

// ── #219 — STEP 1 research honesty / provenance ─────────────────────

describe('runStepResearch — honest fallback + measured provenance (#219)', () => {
  it('falls back to unknowns (never invented facts) when the AI answer is unparseable', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: 'totally not json' };

    const research = await runStepResearch(LEAD, 'user-1');

    expect(research.businessType).toBe('Restaurant'); // niche fallback, not invented
    expect(research.targetMarket).toBe('unknown');
    expect(research.teamSizeEstimate).toBe('unknown');
    expect(research.revenueEstimate).toBe('unknown');
    expect(research.reviewsSummary.averageRating).toBe('4.2'); // known lead fact
    expect(research.reviewsSummary.sentiment).toBe('unknown');
    expect(research.confidence).toBe('low');
    expect(research.summary).toContain('limited evidence');
  });

  it('dataSources provenance is measured server-side — NEVER taken from the AI response', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({
        businessType: 'Independent restaurant',
        dataSources: { websiteFetched: true, webSearchUsed: true, websiteScore: 99 }, // AI-fabricated provenance
        confidence: 'high',
      }),
    };

    const research = await runStepResearch(LEAD, 'user-1');

    // The site fetch failed (mocked) and the web search returned nothing →
    // the MEASURED values win over whatever the AI claimed.
    expect(research.dataSources.websiteFetched).toBe(false);
    expect(research.dataSources.webSearchUsed).toBe(false);
    expect(research.dataSources.websiteScore).toBeNull();
  });

  it('feeds the web_search results into the AI prompt as UNTRUSTED data', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: '{}' };
    await runStepResearch(LEAD, 'user-1');
    const researchCall = ai.calls.find((c) => c.action === 'prospect_pipeline_research');
    expect(researchCall).toBeDefined();
    expect(researchCall!.system).toContain('MEASURED evidence');
    expect(researchCall!.system).toContain('never invent');
  });
});

// ── #219 — STEP 3 offer match honesty ───────────────────────────────

describe('runStepMatch — honest skip / honest no-fit (#219)', () => {
  const GAPS: PipelineGaps = {
    overallDigitalHealthScore: 40,
    gaps: [
      {
        category: 'website_quality',
        gap: 'No online booking on the website',
        evidence: 'No booking flow detected on the fetched pages',
        severity: 'critical',
        businessImpact: 'loses bookings',
      },
    ],
    strengths: [],
  };

  it('skips honestly (no AI call) when no offer profile is configured', async () => {
    const result = await runStepMatch(LEAD, GAPS, [], 'user-1');
    expect(result.skipped).toBe(true);
    expect(result.matches).toEqual([]);
    expect(result.skipReason).toContain('Settings'); // actionable guidance
    expect(ai.calls).toHaveLength(0); // no wasted AI call
  });

  it('reports an honest no-fit instead of inventing a match', async () => {
    ai.nextResult = {
      success: true,
      provider: 'mock',
      content: JSON.stringify({ matchScore: 12, matches: [] }), // AI sees no fit
    };
    const result = await runStepMatch(
      LEAD,
      GAPS,
      [{ id: 'offer_1', label: 'Custom Cake Decorating', category: 'food', description: 'Decorates cakes' }],
      'user-1'
    );
    expect(result.matches).toEqual([]);
    expect(result.matchScore).toBeLessThanOrEqual(20);
    expect(result.opportunityStatement).toContain('No strong offer-gap match');
    expect(result.skipped).toBe(false);
  });
});

// ── #220 — pitch + email honesty ────────────────────────────────────

describe('runStepPitch — projections are estimates, never guarantees (#220)', () => {
  const GAPS: PipelineGaps = {
    overallDigitalHealthScore: 40,
    gaps: [
      {
        category: 'website_quality',
        gap: 'No online booking on the website',
        evidence: 'No booking flow detected on the fetched pages',
        severity: 'critical',
        businessImpact: 'loses bookings',
      },
    ],
    strengths: [],
  };
  const MATCH: PipelineMatch = {
    skipped: false,
    matchScore: 78,
    opportunityStatement: 'Booking gap matches the web offer.',
    matches: [],
  };

  it('the AI prompt forbids presenting projections as guarantees', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: '{}' };
    await runStepPitch(LEAD, { businessType: 'x' } as PipelineResearch, GAPS, MATCH, 'user-1');
    const pitchCall = ai.calls.find((c) => c.action === 'prospect_pipeline_pitch');
    expect(pitchCall).toBeDefined();
    expect(pitchCall!.system).toContain('Never present projections as guarantees');
    expect(pitchCall!.system).toContain('mark it as an estimate');
  });

  it('the deterministic fallback marks its projectedOutcome as an estimate', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: 'unparseable' };
    const pitch = await runStepPitch(LEAD, { businessType: 'x' } as PipelineResearch, GAPS, MATCH, 'user-1');
    expect(pitch.projectedOutcome).toContain('estimate');
    expect(pitch.projectedOutcome.toLowerCase()).toContain('results vary');
    expect(pitch.projectedOutcome.toLowerCase()).not.toContain('guarantee');
    // The fallback pitch is grounded in the measured gap + matched offer.
    expect(pitch.pitch).toContain('No online booking');
  });
});

describe('runStepEmail — research-grounded fallback (#220)', () => {
  const RESEARCH: PipelineResearch = {
    businessType: 'Independent restaurant',
    whatTheySell: ['Dine-in meals'],
    services: [],
    targetMarket: 'Local families',
    teamSizeEstimate: 'unknown',
    revenueEstimate: 'unknown',
    techStack: [],
    socialPresence: { platforms: [], signals: 'none' },
    reviewsSummary: { averageRating: 'unknown', sentiment: 'unknown', highlights: [] },
    confidence: 'low',
    summary: 'Local restaurant with dine-in focus.',
    dataSources: { websiteFetched: false, pagesFetched: [], webSearchUsed: false, websiteScore: null },
  };
  const GAPS: PipelineGaps = {
    overallDigitalHealthScore: 40,
    gaps: [
      {
        category: 'website_quality',
        gap: 'No online booking on the website',
        evidence: 'No booking flow detected on the fetched pages',
        severity: 'critical',
        businessImpact: 'loses bookings',
      },
    ],
    strengths: [],
  };

  it('fallback email names the business and cites the measured #1 gap', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: 'not json' };
    const email = await runStepEmail(
      LEAD,
      RESEARCH,
      GAPS,
      {
        headline: 'h',
        pitch: 'We fix the booking gap.',
        keyPoints: [],
        projectedOutcome: 'Estimated improvement (estimate, results vary)',
        callToAction: 'Worth a 15-minute call this week?',
      },
      'user-1'
    );
    expect(email.subject).toContain('Cavalier Restaurant');
    expect(email.body).toContain('Cavalier Restaurant');
    expect(email.body).toContain('no online booking on the website');
    expect(email.cta).toContain('15-minute call');
  });
});
