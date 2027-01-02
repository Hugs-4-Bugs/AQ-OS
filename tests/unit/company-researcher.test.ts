// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: company-researcher (researchCompany)
// (NEW-01 #219 residual gap-fill)
// ═══════════════════════════════════════════════════════════════════
// researchCompany backs POST /api/company-research and the autonomous
// engine's research step (563 lines) but had ZERO direct tests at the
// time of the f0edae23d audit — a documented residual. This suite pins
// the full contract with every dependency injected:
//   - insufficient credits → honest fallback, no deduction, no AI
//     call, no DB writes
//   - credit deduction failure → honest fallback with the error
//   - successful AI JSON → parsed research persisted to the lead
//     (scores/pitch/techStack metadata) + research_completed activity
//   - AI failure (no content) → full refund + fallback data, but the
//     lead is STILL updated (the research data remains valid)
//   - malformed AI JSON → fallback data (provider marked 'fallback')
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  sufficient: { sufficient: true, balance: 100 },
  deduction: { success: true, newBalance: 95 },
  aiResult: {
    success: true,
    content: 'unused',
    provider: 'z-ai',
    model: 'glm-4',
    tokensUsed: 100,
    latencyMs: 500,
    retries: 0,
  } as {
    success: boolean;
    content: string | null;
    provider: string;
    model: string;
    tokensUsed: number;
    latencyMs: number;
    retries: number;
  },
  leadUpdates: [] as Array<Record<string, unknown>>,
  activities: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      update: vi.fn(async (args: Record<string, unknown>) => {
        state.leadUpdates.push(args);
        return {};
      }),
    },
    leadActivity: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.activities.push(args.data);
        return {};
      }),
    },
  },
}));

vi.mock('@/lib/credit-service', () => ({
  checkCreditSufficiency: vi.fn(async () => state.sufficient),
  deductCredits: vi.fn(async (args: { cost: number }) => {
    if (args.cost < 0) return { success: true, newBalance: 100 };
    return state.deduction;
  }),
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(async () => state.aiResult),
}));

vi.mock('@/lib/ai/ai-audit', () => ({
  logAIAudit: vi.fn(async () => undefined),
}));

vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: vi.fn(async () => undefined),
}));

import { researchCompany } from '@/lib/lead-discovery/company-researcher';
import { checkCreditSufficiency, deductCredits } from '@/lib/credit-service';
import { executeAICompletion } from '@/lib/ai/ai-provider';

const LEAD = {
  id: 'lead-1',
  userId: 'user-1',
  businessName: 'Bright Smiles Dental',
  ownerName: 'Dr. Mehta',
  city: 'Mumbai',
  country: 'India',
  niche: 'Dental',
  website: 'https://brightsmiles.example.com',
};

const SCORE = {
  overallScore: 42,
  hasWebsite: true,
  isMobile: true,
  hasSSL: true,
  loadSpeed: 'slow',
  hasContactInfo: true,
  hasSocialLinks: false,
  hasOnlineBooking: false,
  techStack: ['WordPress', 'jQuery'],
  designAge: 'outdated',
  seoScore: 30,
  gaps: ['No blog content', 'Slow mobile load'],
  opportunityStatement: 'A modern fast site with local SEO can bring more bookings.',
} as Parameters<typeof researchCompany>[1];

const PROFILE = {
  name: 'Aqib',
  businessType: 'digital agency',
  services: 'web design, SEO',
  location: 'Mumbai IN',
} as Parameters<typeof researchCompany>[2];

const GOOD_AI_JSON = JSON.stringify({
  companyDescription: 'A dental clinic in Mumbai serving families.',
  challenges: [
    { challenge: 'No online bookings', solution: 'Booking page', value: 'More appointments' },
  ],
  approachAngle: 'Fast website + local SEO',
  leadTemperature: 'warm',
  leadScore: 72,
  personalizedPitch: 'Your clinic site loads slowly on mobile — we fix that.',
});

beforeEach(() => {
  vi.clearAllMocks();
  state.leadUpdates = [];
  state.activities = [];
  state.sufficient = { sufficient: true, balance: 100 };
  state.deduction = { success: true, newBalance: 95 };
  state.aiResult = {
    success: true,
    content: GOOD_AI_JSON,
    provider: 'z-ai',
    model: 'glm-4',
    tokensUsed: 100,
    latencyMs: 500,
    retries: 0,
  };
});

describe('researchCompany — credit, AI and persistence contract', () => {
  it('insufficient credits → honest fallback, NO deduction, NO AI call, NO DB writes', async () => {
    state.sufficient = { sufficient: false, balance: 2 };
    const result = await researchCompany(LEAD, SCORE, PROFILE);

    expect(result.creditsDeducted).toBe(0);
    expect(result.aiProvider).toBe('fallback');
    // The fallback reuses the measured opportunity statement — the
    // aiProvider='fallback' + creditsDeducted=0 pair is the honest
    // failure signal to callers.
    expect(result.companyDescription).toBe(SCORE.opportunityStatement);
    expect(deductCredits).not.toHaveBeenCalled();
    expect(executeAICompletion).not.toHaveBeenCalled();
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.activities).toHaveLength(0);
  });

  it('credit deduction failure → honest fallback (provider=fallback, nothing deducted)', async () => {
    state.deduction = { success: false, newBalance: 100 } as never;
    const result = await researchCompany(LEAD, SCORE, PROFILE);

    expect(result.creditsDeducted).toBe(0);
    expect(result.aiProvider).toBe('fallback');
    expect(result.companyDescription).toBe(SCORE.opportunityStatement);
    expect(executeAICompletion).not.toHaveBeenCalled();
  });

  it('successful AI JSON → parsed research persisted to the lead + research_completed activity', async () => {
    const result = await researchCompany(LEAD, SCORE, PROFILE);

    expect(result.aiProvider).toBe('z-ai');
    expect(result.creditsDeducted).toBe(5);
    expect(result.leadTemperature).toBe('warm');
    expect(result.leadScore).toBe(72);
    expect(result.personalizedPitch).toContain('mobile');

    // The lead row is updated with the parsed research...
    expect(state.leadUpdates).toHaveLength(1);
    const update = state.leadUpdates[0] as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    expect(update.where).toEqual({ id: 'lead-1' });
    expect(update.data.replyScore).toBe(72);
    expect(update.data.opportunityNotes).toBe(result.personalizedPitch);
    const metadata = JSON.parse(String(update.data.techStack)) as {
      companyDescription: string;
      aiProvider: string;
    };
    expect(metadata.companyDescription).toBe('A dental clinic in Mumbai serving families.');
    expect(metadata.aiProvider).toBe('z-ai');

    // ...and the activity records the completion honestly.
    expect(state.activities).toHaveLength(1);
    const activity = state.activities[0] as { type: string; description: string };
    expect(activity.type).toBe('research_completed');
    expect(activity.description).toContain('warm lead (score: 72/100)');
  });

  it('AI failure → FULL refund + fallback data, and the lead is still updated', async () => {
    state.aiResult = {
      success: false,
      content: null,
      provider: 'z-ai',
      model: 'glm-4',
      tokensUsed: 0,
      latencyMs: 10,
      retries: 1,
    };
    const result = await researchCompany(LEAD, SCORE, PROFILE);

    expect(result.aiProvider).toBe('fallback');
    expect(result.creditsDeducted).toBe(0);
    // Deducted 5 once, then refunded -5.
    const calls = vi.mocked(deductCredits).mock.calls;
    const costs = calls.map((c) => c[0].cost);
    expect(costs).toContain(-5);
    // The fallback research data is still persisted (the contract:
    // "don't fail the whole operation — the research data is still valid").
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.activities).toHaveLength(1);
    expect(result.leadTemperature).toBe('warm'); // fallback from overallScore 42
  });

  it('malformed AI JSON → fallback data with provider "fallback" (parse never throws out)', async () => {
    state.aiResult = { ...state.aiResult, content: '<<<<not-json>>>>' };
    const result = await researchCompany(LEAD, SCORE, PROFILE);

    expect(result.aiProvider).toBe('fallback');
    expect(result.companyDescription).toBeTruthy();
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.activities).toHaveLength(1);
  });

  it('checks sufficiency for the documented 5-credit research cost before anything else', async () => {
    await researchCompany(LEAD, SCORE, PROFILE);
    expect(vi.mocked(checkCreditSufficiency).mock.calls[0]).toEqual(['user-1', 5]);
  });
});
