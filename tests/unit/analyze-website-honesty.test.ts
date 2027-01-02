// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — analyze-website honesty regression tests
// NEW-01 §2.3 (issues #207, #219)
//
// The route previously asked the LLM to "make educated assessments"
// about a site it never fetched — fabricated uiUx/seo/content scores
// presented as an analysis. It now runs the measured website scorer
// (the same one discovery/company-research/pipeline use), maps the
// measured signals onto the response shape, uses the LLM ONLY to word a
// summary grounded in the measured JSON, and returns an explicit basis.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; orgId: string | null },
  lead: null as null | Record<string, unknown>,
  aiCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) => {
    if (!state.user) {
      return Response.json({ error: 'Authentication required' }, { status: 401 });
    }
    return handler(state.user);
  }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.lead && (state.lead as { id: string }).id === where.id ? { ...state.lead } : null
      ),
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: vi.fn(
    (lead: { userId: string; orgId: string | null }, user: { id: string; orgId: string | null }) =>
      lead.userId === user.id || (!!lead.orgId && lead.orgId === user.orgId)
  ),
}));

const scorer = vi.hoisted(() => ({
  next: null as null | Record<string, unknown>,
}));

const ai = vi.hoisted(() => ({ nextResult: null as null | Record<string, unknown> }));

vi.mock('@/lib/lead-discovery/website-scorer', () => ({
  analyzeWebsite: vi.fn(async () => scorer.next),
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(async (req: Record<string, unknown>, _userId: string, _action: string) => {
    state.aiCalls.push(req);
    if (ai.nextResult !== null) return ai.nextResult;
    return { success: true, provider: 'mock', content: 'Measured summary from AI.' };
  }),
  AI_CONFIG: {},
}));

import { POST, measuredBucket } from '@/app/api/leads/[id]/analyze-website/route';

const LEAD_ID = 'lead-site-1';
const OWNER = { id: 'user-owner-1', orgId: null };

function baseLead() {
  return {
    id: LEAD_ID,
    userId: OWNER.id,
    orgId: null,
    businessName: 'Measure Co',
    website: 'https://measure.example',
    niche: 'Restaurant',
    country: 'India',
    communications: [],
  };
}

function request() {
  return { json: async () => ({}) } as unknown as Parameters<typeof POST>[0];
}

function routeContext(id = LEAD_ID) {
  return { params: Promise.resolve({ id }) };
}

const MEASURED_OK = {
  overallScore: 62,
  hasWebsite: true,
  isMobile: true,
  hasSSL: true,
  loadSpeed: 'fast',
  hasContactInfo: false,
  hasSocialLinks: false,
  hasOnlineBooking: false,
  techStack: ['WordPress'],
  designAge: 'older',
  seoScore: 48,
  gaps: ['No online booking on the website', 'Slow image loading'],
  opportunityStatement: 'Fix booking and speed.',
};

beforeEach(() => {
  state.user = OWNER;
  state.lead = baseLead();
  state.aiCalls.length = 0;
  ai.nextResult = null;
  scorer.next = { ...MEASURED_OK };
});

describe('POST /api/leads/[id]/analyze-website — measured honesty (NEW-01)', () => {
  it('returns basis "measured" with numbers mapped from the real fetch', async () => {
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.basis).toBe('measured');
    expect(body.analysis.basis).toBe('measured');
    expect(body.analysis.overallScore).toBe(62); // the MEASURED score
    expect(body.analysis.seoAssessment).toBe('average'); // bucket(48)
    expect(body.analysis.mobileResponsiveness).toBe('good'); // mobile + fast
    expect(body.analysis.ctaEffectiveness).toBe('poor'); // no booking + no contact info measured
    // improvements grounded in measured signals
    const areas = body.analysis.recommendedImprovements.map((r: { area: string }) => r.area);
    expect(areas).toContain('Contact visibility');
    expect(areas).toContain('Online booking');
  });

  it('sends the measured JSON to the AI and uses its grounded wording', async () => {
    ai.nextResult = { success: true, provider: 'mock', content: 'Grounded AI summary.' };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.analysis.analysisSummary).toBe('Grounded AI summary.');
    // The AI prompt must contain the measured data — grounding is verifiable.
    expect(state.aiCalls).toHaveLength(1);
    const messages = state.aiCalls[0].messages as Array<{ role: string; content: string }>;
    const userContent = messages.find((m) => m.role === 'user')?.content ?? '';
    expect(userContent).toContain('"overallScore":62');
    expect(userContent).toContain('"seoScore":48');
    expect(userContent).toContain('No online booking on the website');
    expect(JSON.stringify(messages)).toContain('MEASURED');
  });

  it('keeps the measured result (with a deterministic summary) when the AI pass fails', async () => {
    ai.nextResult = { success: false, provider: 'mock', error: 'provider down' };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.basis).toBe('measured');
    expect(body.analysis.overallScore).toBe(62); // measured numbers survive
    expect(body.analysis.analysisSummary).toContain('Measured analysis of');
    expect(body.analysis.analysisSummary).toContain('62/100');
  });

  it('returns 403 with the consent code when the AI boundary is consent-blocked', async () => {
    ai.nextResult = { success: false, provider: 'mock', error: 'AI processing consent required', errorCode: 'AI_CONSENT_REQUIRED' };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('AI_CONSENT_REQUIRED');
  });

  it('never calls the AI and never fabricates scores when the site is unreachable', async () => {
    scorer.next = {
      ...MEASURED_OK,
      hasWebsite: false,
      overallScore: 15, // the scorer's honest no-website result
    };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.basis).toBe('unreachable');
    expect(body.analysis.basis).toBe('unreachable');
    expect(state.aiCalls).toHaveLength(0); // no AI interpretation of a site never fetched
    expect(body.analysis.analysisSummary).toContain('could not be fetched');
    expect(body.analysis.recommendedImprovements[0].area).toBe('Website availability');
    expect(body.analysis.overallScore).toBe(15); // the honest measured failure score
  });

  it('preserves authorization: foreign lead is denied', async () => {
    state.user = { id: 'user-foreign-1', orgId: null };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(403);
  });

  it('rejects leads without a website URL', async () => {
    state.lead = { ...baseLead(), website: null };
    const res = (await POST(request(), routeContext())) as Response;
    expect(res.status).toBe(400);
  });

  it('measuredBucket maps score ranges to assessments', () => {
    expect(measuredBucket(85)).toBe('excellent');
    expect(measuredBucket(70)).toBe('good');
    expect(measuredBucket(45)).toBe('average');
    expect(measuredBucket(10)).toBe('poor');
  });
});
