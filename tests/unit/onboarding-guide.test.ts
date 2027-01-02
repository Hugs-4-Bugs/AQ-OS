// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Guided Onboarding Workflow (NEW-09)
// ═══════════════════════════════════════════════════════════════════
// Covers: step-definition integrity, artifact-based progress,
// recordAdoptionEvent idempotency (P2002 → no-op), event-type
// validation, blocked states, and the guide route's step-completion
// recording.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  db: {
    adoptionEvent: { create: vi.fn() },
    connectedAccount: { count: vi.fn() },
    lead: { count: vi.fn() },
    leadAnalysis: { count: vi.fn() },
    leadScore: { count: vi.fn() },
    outreachMessage: { count: vi.fn() },
    messageDraft: { count: vi.fn() },
    meeting: { count: vi.fn() },
    deal: { count: vi.fn() },
  },
}));

// Partial mock: only resolveUserPlan is controlled; the real
// checkEntitlement / getUpgradeRequiredPlan stay in force.
vi.mock('@/lib/entitlement-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlement-service')>();
  return { ...actual, resolveUserPlan: vi.fn() };
});

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (_request: unknown, handler: (user: { id: string; orgId: string | null }) => Promise<unknown>) =>
      handler({ id: 'user-1', orgId: null })
  ),
}));

// Preserve NextRequest; replace NextResponse.json with a plain object
// so assertions can read status/body directly (repo convention).
vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    NextResponse: {
      ...actual.NextResponse,
      json: (body: unknown, init?: { status?: number }) => ({
        status: init?.status ?? 200,
        body,
        json: async () => body,
      }),
    },
  };
});

import { db } from '@/lib/db';
import { resolveUserPlan } from '@/lib/entitlement-service';
import {
  GUIDED_WORKFLOW_STEPS,
  GUIDE_STEP_IDS,
  getGuideProgress,
  countCompletedSteps,
  getGuideStep,
  type GuideDb,
} from '@/lib/onboarding/guided-workflow-steps';
import {
  ADOPTION_EVENT_TYPES,
  GUIDE_STEP_EVENT_PREFIX,
  STATIC_ADOPTION_EVENT_TYPES,
  getOnboardingGuide,
  isValidAdoptionEventType,
  recordAdoptionEvent,
} from '@/lib/onboarding/guided-workflow-service';
import { GET as guideGET, POST as guidePOST } from '@/app/api/onboarding/guide/route';

const mockDb = db as unknown as {
  [model: string]: { count: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
};
const mockResolveUserPlan = vi.mocked(resolveUserPlan);

/** A GuideDb built from the mocked prisma db. */
const guideDb = db as unknown as GuideDb;

beforeEach(() => {
  vi.clearAllMocks();
  // Default: nothing exists.
  for (const model of [
    'connectedAccount',
    'lead',
    'leadAnalysis',
    'leadScore',
    'outreachMessage',
    'messageDraft',
    'meeting',
    'deal',
  ]) {
    mockDb[model].count.mockResolvedValue(0);
  }
  mockDb.adoptionEvent.create.mockResolvedValue({ id: 'event-1' });
  mockResolveUserPlan.mockResolvedValue({ plan: 'free', source: 'db' });
});

// ── Step-definition integrity ───────────────────────────────────────

describe('GUIDED_WORKFLOW_STEPS integrity', () => {
  it('defines exactly 12 steps', () => {
    expect(GUIDED_WORKFLOW_STEPS).toHaveLength(12);
    expect(GUIDE_STEP_IDS).toHaveLength(12);
  });

  it('has strictly ordered steps 1..12', () => {
    GUIDED_WORKFLOW_STEPS.forEach((step, index) => {
      expect(step.order).toBe(index + 1);
    });
  });

  it('has unique step ids', () => {
    const ids = GUIDED_WORKFLOW_STEPS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every step has non-empty title, description and evidence hint', () => {
    for (const step of GUIDED_WORKFLOW_STEPS) {
      expect(step.title.trim().length).toBeGreaterThan(0);
      expect(step.description.trim().length).toBeGreaterThan(0);
      expect(step.evidenceHint.trim().length).toBeGreaterThan(0);
    }
  });

  it('every step defines a real completion check function', () => {
    for (const step of GUIDED_WORKFLOW_STEPS) {
      expect(typeof step.completionCheck).toBe('function');
    }
  });

  it('milestone events (where present) are in the adoption catalog', () => {
    for (const step of GUIDED_WORKFLOW_STEPS) {
      if (step.milestoneEvent) {
        expect((STATIC_ADOPTION_EVENT_TYPES as readonly string[])).toContain(step.milestoneEvent);
      }
    }
  });

  it('covers the full pipeline: connect → ... → pipeline', () => {
    expect(GUIDED_WORKFLOW_STEPS[0].id).toBe('connect_account');
    expect(GUIDED_WORKFLOW_STEPS[1].id).toBe('discover_leads');
    expect(GUIDED_WORKFLOW_STEPS[11].id).toBe('track_pipeline');
  });

  it('getGuideStep looks up by id and returns undefined for unknown ids', () => {
    expect(getGuideStep('discover_leads')?.order).toBe(2);
    expect(getGuideStep('nope')).toBeUndefined();
  });
});

// ── Artifact-based progress ─────────────────────────────────────────

describe('getGuideProgress computes from real artifacts', () => {
  it('3 leads + 0 analyses → discovery complete, research not', async () => {
    mockDb.lead.count.mockResolvedValue(3);
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    const discover = progress.steps.find((s) => s.id === 'discover_leads');
    const research = progress.steps.find((s) => s.id === 'review_research');
    expect(discover?.completed).toBe(true);
    expect(research?.completed).toBe(false);
    expect(progress.completedCount).toBe(1);
    expect(progress.completionRate).toBe(0.08);
  });

  it('empty workspace → zero completion', async () => {
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    expect(progress.completedCount).toBe(0);
    expect(progress.totalSteps).toBe(12);
    expect(progress.completionRate).toBe(0);
  });

  it('full artifact set → all 12 steps complete, rate 1', async () => {
    for (const model of [
      'connectedAccount',
      'lead',
      'leadAnalysis',
      'leadScore',
      'outreachMessage',
      'messageDraft',
      'meeting',
      'deal',
    ]) {
      mockDb[model].count.mockResolvedValue(1);
    }
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    expect(progress.completedCount).toBe(12);
    expect(progress.completionRate).toBe(1);
  });

  it('a query error means no evidence — the step stays incomplete', async () => {
    mockDb.lead.count.mockRejectedValue(new Error('db down'));
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    expect(progress.steps.find((s) => s.id === 'discover_leads')?.completed).toBe(false);
  });

  it('org scope widens the lead ownership filter (OR clause)', async () => {
    mockDb.lead.count.mockResolvedValue(2);
    await getGuideProgress({ db: guideDb, userId: 'user-1', orgId: 'org-1' });
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where).toEqual({ OR: [{ userId: 'user-1' }, { orgId: 'org-1' }] });
  });

  it('lead-scoped models query through the lead relation', async () => {
    await getGuideProgress({ db: guideDb, userId: 'user-1' });
    const where = mockDb.leadAnalysis.count.mock.calls[0][0].where;
    expect(where.lead).toEqual({ userId: 'user-1' });
  });

  it('outreach statuses only count real states: draft vs sent vs replied', async () => {
    mockDb.outreachMessage.count.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) => {
        const flat = JSON.stringify(where);
        if (flat.includes('replied')) return 0; // replied state
        if (flat.includes('sent')) return 0; // sent state
        return 1; // draft exists
      }
    );
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    expect(progress.steps.find((s) => s.id === 'personalize_outreach')?.completed).toBe(true);
    expect(progress.steps.find((s) => s.id === 'send_approved_outreach')?.completed).toBe(false);
    expect(progress.steps.find((s) => s.id === 'handle_reply')?.completed).toBe(false);
  });

  it('countCompletedSteps matches the progress count', async () => {
    mockDb.lead.count.mockResolvedValue(5);
    mockDb.leadAnalysis.count.mockResolvedValue(1);
    const count = await countCompletedSteps(guideDb, { userId: 'user-1', orgId: null });
    const progress = await getGuideProgress({ db: guideDb, userId: 'user-1' });
    expect(count).toBe(progress.completedCount);
  });
});

// ── Adoption event catalog + validation ──────────────────────────────

describe('adoption event type catalog', () => {
  it('documents the static milestone/engagement types', () => {
    expect((STATIC_ADOPTION_EVENT_TYPES as readonly string[])).toContain('first_lead_discovered');
    expect((STATIC_ADOPTION_EVENT_TYPES as readonly string[])).toContain('guide_completed');
    expect((STATIC_ADOPTION_EVENT_TYPES as readonly string[])).toContain('feedback_submitted');
    expect(STATIC_ADOPTION_EVENT_TYPES).toHaveLength(10);
  });

  it('catalog includes the templated step family', () => {
    expect(ADOPTION_EVENT_TYPES).toContain('guide_step_completed:<stepId>');
    expect(GUIDE_STEP_EVENT_PREFIX).toBe('guide_step_completed:');
  });

  it('validates static types', () => {
    expect(isValidAdoptionEventType('first_reply_received')).toBe(true);
    expect(isValidAdoptionEventType('made_up_event')).toBe(false);
  });

  it('validates guide step events against real step ids only', () => {
    expect(isValidAdoptionEventType('guide_step_completed:discover_leads')).toBe(true);
    expect(isValidAdoptionEventType('guide_step_completed:not_a_step')).toBe(false);
  });
});

// ── recordAdoptionEvent: idempotent, never throws ──────────────────

describe('recordAdoptionEvent', () => {
  it('creates the event and returns recorded=true', async () => {
    mockDb.adoptionEvent.create.mockResolvedValue({ id: 'evt-1' });
    const result = await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'first_lead_discovered',
    });
    expect(result.recorded).toBe(true);
    expect(result.deduplicated).toBe(false);
    expect(result.eventId).toBe('evt-1');
    const call = mockDb.adoptionEvent.create.mock.calls[0][0];
    expect(call.data.eventType).toBe('first_lead_discovered');
    expect(call.data.entityRef).toBe('');
    expect(call.data.metadata).toBe('{}');
  });

  it('P2002 unique violation is a no-op success (idempotent)', async () => {
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    mockDb.adoptionEvent.create.mockRejectedValue(p2002);
    const result = await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'guide_step_completed:discover_leads',
    });
    expect(result.recorded).toBe(true);
    expect(result.deduplicated).toBe(true);
  });

  it('message-based unique violation is also treated as dedup', async () => {
    mockDb.adoptionEvent.create.mockRejectedValue(
      new Error('Unique constraint failed on the fields: (`userId`,`eventType`,`entityRef`)')
    );
    const result = await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'first_deal_won',
    });
    expect(result.recorded).toBe(true);
    expect(result.deduplicated).toBe(true);
  });

  it('other errors are returned, never thrown', async () => {
    mockDb.adoptionEvent.create.mockRejectedValue(new Error('disk full'));
    const result = await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'first_deal_won',
    });
    expect(result.recorded).toBe(false);
    expect(result.reason).toBe('error');
    expect(result.detail).toBe('disk full');
  });

  it('invalid event types are rejected without touching the DB', async () => {
    const result = await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'not_in_catalog',
    });
    expect(result.recorded).toBe(false);
    expect(result.reason).toBe('invalid_event_type');
    expect(mockDb.adoptionEvent.create).not.toHaveBeenCalled();
  });

  it('missing userId is invalid input', async () => {
    const result = await recordAdoptionEvent({ userId: '', eventType: 'guide_completed' });
    expect(result.recorded).toBe(false);
    expect(result.reason).toBe('invalid_input');
  });

  it('serializes metadata to JSON', async () => {
    mockDb.adoptionEvent.create.mockResolvedValue({ id: 'evt-2' });
    await recordAdoptionEvent({
      userId: 'user-1',
      eventType: 'feedback_submitted',
      metadata: { rating: 4 },
    });
    const call = mockDb.adoptionEvent.create.mock.calls[0][0];
    expect(call.data.metadata).toBe('{"rating":4}');
  });
});

// ── getOnboardingGuide: guidance + honest blocked states ────────────

describe('getOnboardingGuide', () => {
  it('returns progress with 12 steps and support channels', async () => {
    const guide = await getOnboardingGuide({ userId: 'user-1' });
    expect(guide.progress.totalSteps).toBe(12);
    expect(guide.support.supportTicketsUrl).toContain('/api/support');
    expect(guide.support.feedbackUrl).toBe('/api/onboarding/feedback');
  });

  it('first incomplete step is offered as available next step', async () => {
    const guide = await getOnboardingGuide({ userId: 'user-1' });
    expect(guide.nextStep?.stepId).toBe('connect_account');
    expect(guide.nextStep?.state).toBe('available');
    expect(guide.nextStep?.whatToDo.length).toBeGreaterThan(0);
  });

  it('free plan: research steps are honestly blocked with the required plan', async () => {
    mockResolveUserPlan.mockResolvedValue({ plan: 'free', source: 'db' });
    const guide = await getOnboardingGuide({ userId: 'user-1' });
    const research = guide.blockedSteps.find((s) => s.stepId === 'review_research');
    expect(research).toBeDefined();
    expect(research?.state).toBe('blocked');
    expect(research?.requiredPlan).toBe('pro');
    expect(research?.blockedReason).toContain('deep_analysis');
  });

  it('free plan: sending is blocked until an email account is connected', async () => {
    mockDb.connectedAccount.count.mockResolvedValue(0);
    const guide = await getOnboardingGuide({ userId: 'user-1' });
    const send = guide.blockedSteps.find((s) => s.stepId === 'send_approved_outreach');
    expect(send?.blockedReason).toContain('connected email account');
    expect(send?.whatToDo[0]).toContain('Connect an email account');
  });

  it('pro plan: research steps are not plan-blocked', async () => {
    mockResolveUserPlan.mockResolvedValue({ plan: 'pro', source: 'db' });
    const guide = await getOnboardingGuide({ userId: 'user-1' });
    expect(guide.blockedSteps.find((s) => s.stepId === 'review_research')).toBeUndefined();
  });

  it('records guide_completed once all steps have real artifacts', async () => {
    for (const model of [
      'connectedAccount',
      'lead',
      'leadAnalysis',
      'leadScore',
      'outreachMessage',
      'messageDraft',
      'meeting',
      'deal',
    ]) {
      mockDb[model].count.mockResolvedValue(1);
    }
    await getOnboardingGuide({ userId: 'user-1' });
    const types = mockDb.adoptionEvent.create.mock.calls.map((c) => c[0].data.eventType);
    expect(types).toContain('guide_completed');
  });

  it('does not record guide_completed while steps are incomplete', async () => {
    await getOnboardingGuide({ userId: 'user-1' });
    expect(mockDb.adoptionEvent.create).not.toHaveBeenCalled();
  });
});

// ── Guide route ─────────────────────────────────────────────────────

describe('POST /api/onboarding/guide', () => {
  it('records guide_step_completed and returns fresh artifact progress', async () => {
    mockDb.lead.count.mockResolvedValue(1); // artifact exists
    const request = new NextRequest('http://x/api/onboarding/guide', {
      method: 'POST',
      body: JSON.stringify({ stepId: 'discover_leads' }),
    });
    const res = (await guidePOST(request)) as unknown as {
      status: number;
      body: { success: boolean; stepCompleted: boolean; eventRecorded: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.eventRecorded).toBe(true);
    expect(res.body.stepCompleted).toBe(true);

    const eventTypes = mockDb.adoptionEvent.create.mock.calls.map((c) => c[0].data.eventType);
    expect(eventTypes).toContain('guide_step_completed:discover_leads');
    // Artifact exists → the canonical milestone is also measured.
    expect(eventTypes).toContain('first_lead_discovered');
  });

  it('marking a step does NOT complete it without the artifact', async () => {
    mockDb.lead.count.mockResolvedValue(0); // no artifact
    const request = new NextRequest('http://x/api/onboarding/guide', {
      method: 'POST',
      body: JSON.stringify({ stepId: 'discover_leads' }),
    });
    const res = (await guidePOST(request)) as unknown as {
      body: { stepCompleted: boolean; eventRecorded: boolean };
    };
    expect(res.body.stepCompleted).toBe(false); // honest: artifact missing
    expect(res.body.eventRecorded).toBe(true); // engagement still recorded
  });

  it('unknown stepId → 400 with the valid step list', async () => {
    const request = new NextRequest('http://x/api/onboarding/guide', {
      method: 'POST',
      body: JSON.stringify({ stepId: 'not_a_step' }),
    });
    const res = (await guidePOST(request)) as unknown as {
      status: number;
      body: { error: string; validStepIds: string[] };
    };
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Unknown stepId');
    expect(res.body.validStepIds).toHaveLength(12);
  });

  it('invalid JSON body → 400', async () => {
    const request = new NextRequest('http://x/api/onboarding/guide', {
      method: 'POST',
      body: 'not json',
    });
    const res = (await guidePOST(request)) as unknown as { status: number };
    expect(res.status).toBe(400);
  });
});

describe('GET /api/onboarding/guide', () => {
  it('returns the full guide payload', async () => {
    const res = (await guideGET(
      new NextRequest('http://x/api/onboarding/guide')
    )) as unknown as {
      status: number;
      body: { progress: { totalSteps: number }; plan: string; nextStep: { stepId: string } };
    };
    expect(res.status).toBe(200);
    expect(res.body.progress.totalSteps).toBe(12);
    expect(res.body.plan).toBe('free');
    expect(res.body.nextStep.stepId).toBe('connect_account');
  });
});
