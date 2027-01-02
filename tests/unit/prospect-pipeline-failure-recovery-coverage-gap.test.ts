// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Prospect pipeline failure / recovery coverage-gap tests
// NEW-01 / EXP-01.4 (issues #219, #222)
//
// Issue #222 requires failures to be visible, partial states to be
// retained, recovery to work, and retries to never double-charge. The
// 12-stage E2E covers only the happy path (plus the ALREADY_RUNNING
// guard). These unit tests pin the failure/recovery contracts of
// src/lib/prospecting/pipeline.ts:
//
//   • STEP 1 failure → run marked failed, FULL 7-credit refund,
//     prospect_pipeline_failed activity + failure notification
//     (next-action visibility);
//   • later-step failure → the completed STEP 1 research is RETAINED
//     (partial state), only the 2 outreach credits are refunded;
//   • a stale running run (>10 min) is failed and a NEW run starts
//     (recovery from a crashed/partial state) — a fresh run is rejected
//     with ALREADY_RUNNING (duplicate-run prevention guard);
//   • getLatestPipelineForLead surfaces status/stepStatus/progress/error
//     for a failed run (next-action visibility for the UI).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  // Keyed pipeline rows — the service re-reads the row after every
  // update, so saveStepResult's partial states are observable per id.
  pipelines: new Map<string, Record<string, unknown>>(),
  pipelineUpdates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
  createdPipelines: [] as Array<Record<string, unknown>>,
  runningRows: [] as Array<Record<string, unknown> | null>,
  leadRow: 'lead-pipe-1' as string | null, // null → lead lookup misses
  leadUpdates: [] as Array<Record<string, unknown>>,
  activities: [] as Array<Record<string, unknown>>,
  outreachCreated: [] as Array<Record<string, unknown>>,
  refunds: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
  stepResearch: vi.fn(),
  stepGaps: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    prospectPipeline: {
      findFirst: vi.fn(async () => state.runningRows.shift() ?? null),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.pipelines.get(where.id);
        return row ? { ...row } : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.createdPipelines.push(data);
        const row = { id: `pipe-created-${state.createdPipelines.length}`, ...data };
        state.pipelines.set(row.id, row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        state.pipelineUpdates.push({ where, data });
        const current = state.pipelines.get(where.id) ?? { id: where.id };
        const next = { ...current, ...data };
        state.pipelines.set(where.id, next);
        return next;
      }),
    },
    lead: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id !== 'lead-pipe-1' || state.leadRow === null) return null;
        return {
          id: 'lead-pipe-1',
          userId: 'user-pipe-1',
          businessName: 'Cavalier Restaurant',
          website: null, // no website → no fetch path
          niche: 'Restaurant',
          city: 'Pune',
          country: 'India',
          email: 'owner@cavalier.example',
          phone: null,
          rating: 4.2,
          reviews: '40',
          ownerName: 'Meera',
          hasWebsite: false,
        };
      }),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.leadUpdates.push(data);
        return { count: 1 };
      }),
    },
    leadActivity: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.activities.push(data);
        return data;
      }),
    },
    outreachMessage: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.outreachCreated.push(data);
        return { id: `outreach-${state.outreachCreated.length}`, ...data };
      }),
    },
    userSettings: {
      findUnique: vi.fn(async () => null), // no offers configured → honest skip
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: vi.fn(async () => ({ ok: true, lead: { id: 'lead-pipe-1', userId: 'user-pipe-1' } })),
}));

vi.mock('@/lib/credit-service', () => ({
  checkCreditSufficiency: vi.fn(async () => ({ sufficient: true, balance: 50 })),
  deductCredits: vi.fn(async () => ({ success: true, newBalance: 43 })),
  refundCredits: vi.fn(async (args: Record<string, unknown>) => {
    state.refunds.push(args);
    return { success: true };
  }),
}));

vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/ai/ai-audit', () => ({ logAIAudit: vi.fn(async () => {}) }));

vi.mock('@/lib/notification-service', () => ({
  createNotificationOnce: vi.fn(async (args: Record<string, unknown>) => {
    state.notifications.push(args);
    return {};
  }),
}));

// Network boundaries — the pipeline must never hit them in unit tests.
vi.mock('@/lib/lead-discovery/website-scorer', () => ({
  analyzeWebsite: vi.fn(async () => null),
}));
vi.mock('@/lib/prospecting/website-fetch', () => ({
  fetchSiteBundle: vi.fn(async () => ({ homepage: null, subPages: [] })),
  buildSiteTextBundle: vi.fn(() => ''),
  normalizeUrl: vi.fn(() => null),
}));

// Step boundary — the orchestrator's failure semantics are under test,
// not the steps themselves (they have their own suite:
// tests/unit/prospect-pipeline-steps-coverage-gap.test.ts).
vi.mock('@/lib/prospecting/pipeline-steps', () => ({
  runStepResearch: state.stepResearch,
  runStepGaps: state.stepGaps,
  runStepMatch: vi.fn(async () => ({ skipped: true, matchScore: 0, matches: [], opportunityStatement: '' })),
  runStepPitch: vi.fn(async () => ({ headline: 'h', pitch: 'p', keyPoints: [], projectedOutcome: 'e', callToAction: 'c' })),
  runStepEmail: vi.fn(async () => ({ subject: 's', body: 'b', cta: 'c' })),
}));

vi.mock('@/lib/prospecting/strategy', () => ({
  runStepStrategy: vi.fn(async () => ({
    howWeCanHelpSummary: 'insufficient data',
    opportunities: [],
    serviceMapping: null,
    qualification: { insufficientData: true, disqualifiers: ['no data'] },
    strategyVersion: 2,
  })),
  fallbackStrategy: vi.fn(() => ({ howWeCanHelpSummary: 'fallback', opportunities: [], strategyVersion: 2 })),
}));

import { getLatestPipelineForLead, runProspectPipeline, startProspectPipeline } from '@/lib/prospecting/pipeline';

const PIPE = 'pipe-run-1';

function seedPipeline(over: Partial<Record<string, unknown>> = {}) {
  state.pipelines.set(PIPE, {
    id: PIPE,
    leadId: 'lead-pipe-1',
    userId: 'user-pipe-1',
    status: 'running',
    currentStep: 1,
    totalSteps: 5,
    stepStatus: JSON.stringify({ '1': 'running', '2': 'pending', '3': 'pending', '3b': 'pending', '4': 'pending', '5': 'pending' }),
    progress: 0,
    startedAt: new Date(),
    createdAt: new Date(),
    completedAt: null,
    error: null,
    outreachMessageId: null,
    overallScore: null,
    temperature: null,
    ...over,
  });
}

const row = () => state.pipelines.get(PIPE) as Record<string, unknown>;

beforeEach(() => {
  state.pipelines.clear();
  state.pipelineUpdates.length = 0;
  state.createdPipelines.length = 0;
  state.runningRows.length = 0;
  state.leadRow = 'lead-pipe-1';
  state.leadUpdates.length = 0;
  state.activities.length = 0;
  state.outreachCreated.length = 0;
  state.refunds.length = 0;
  state.notifications.length = 0;
  state.stepResearch.mockReset();
  state.stepGaps.mockReset();
  // Healthy defaults — individual tests override to force failures.
  state.stepResearch.mockResolvedValue({ businessType: 'Independent restaurant', dataSources: {} });
  state.stepGaps.mockResolvedValue({ overallDigitalHealthScore: 0, gaps: [], strengths: [] });
  vi.clearAllMocks();
});

describe('runProspectPipeline — failure refunds + partial-state retention (#222)', () => {
  it('STEP 1 failure → run failed, FULL 7-credit refund, honest failure activity + notification', async () => {
    seedPipeline();
    state.stepResearch.mockRejectedValue(new Error('research provider down'));

    await runProspectPipeline(PIPE);

    // Full refund — nothing was delivered.
    expect(state.refunds).toHaveLength(1);
    expect(state.refunds[0]).toMatchObject({ amount: 7, referenceId: PIPE });

    // The run row ends failed with the honest error.
    expect(row().status).toBe('failed');
    expect(String(row().error)).toContain('research provider down');
    expect(row().completedAt).toBeInstanceOf(Date);

    // Next-action visibility: activity + notification for the user.
    const activity = state.activities.find((a) => a.type === 'prospect_pipeline_failed');
    expect(activity).toBeDefined();
    expect(String(activity!.description)).toContain('All 7 credits refunded');
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].type).toBe('system_failure');
  });

  it('later-step failure → STEP 1 results RETAINED and only the 2 outreach credits refunded', async () => {
    seedPipeline();
    const research = { businessType: 'Independent restaurant', dataSources: { websiteFetched: false } };
    state.stepResearch.mockResolvedValue(research);
    state.stepGaps.mockRejectedValue(new Error('gap provider down'));

    await runProspectPipeline(PIPE);

    // Partial state retained: the completed research JSON is persisted.
    expect(row().step1ResearchJson).toBe(JSON.stringify(research));
    expect(String(row().stepStatus)).toContain('"1":"completed"');

    // Analysis was delivered → only the outreach credits come back.
    expect(state.refunds).toHaveLength(1);
    expect(state.refunds[0]).toMatchObject({ amount: 2 });

    expect(row().status).toBe('failed');
    const activity = state.activities.find((a) => a.type === 'prospect_pipeline_failed');
    expect(String(activity!.description)).toContain('Analysis results saved');
    expect(String(activity!.description)).toContain('2 credits refunded');
  });

  it('a missing lead fails the run honestly (no refund was issued from this row)', async () => {
    seedPipeline({ leadId: 'lead-gone' });
    await runProspectPipeline(PIPE);
    expect(row().status).toBe('failed');
    expect(String(row().error)).toContain('Lead no longer exists');
    expect(state.refunds).toHaveLength(0);
  });
});

describe('startProspectPipeline — one-live-run guard + stale-run recovery (#222)', () => {
  it('rejects a duplicate start while a run is live (ALREADY_RUNNING)', async () => {
    state.runningRows.push({ id: 'pipe-live', status: 'running', startedAt: new Date() });

    const result = await startProspectPipeline('user-pipe-1', 'lead-pipe-1');

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ALREADY_RUNNING');
    expect(state.createdPipelines).toHaveLength(0); // no duplicate run row
  });

  it('fails a STALE running run (>10 min) and starts a fresh one (crash recovery)', async () => {
    state.runningRows.push({
      id: 'pipe-stale',
      status: 'running',
      startedAt: new Date(Date.now() - 11 * 60 * 1000), // 11 minutes ago
    });

    const result = await startProspectPipeline('user-pipe-1', 'lead-pipe-1');

    expect(result.success).toBe(true);
    expect(result.pipelineId).toBeTruthy();
    // The stale row was explicitly failed (visible state, not a zombie).
    const staleFail = state.pipelineUpdates.find(
      (u) => u.where.id === 'pipe-stale' && u.data.status === 'failed'
    );
    expect(staleFail).toBeDefined();
    expect(String(staleFail!.data.error)).toContain('stale');
    // A new run row was created in running state.
    expect(state.createdPipelines).toHaveLength(1);
    expect(state.createdPipelines[0].status).toBe('running');
  });
});

describe('getLatestPipelineForLead — failed-run visibility for the UI (#222)', () => {
  it('surfaces status, parsed stepStatus, progress and error for a failed run', async () => {
    const { db } = await import('@/lib/db');
    vi.mocked(db.prospectPipeline.findFirst).mockResolvedValueOnce({
      id: 'pipe-failed-1',
      leadId: 'lead-pipe-1',
      userId: 'user-pipe-1',
      status: 'failed',
      currentStep: 2,
      totalSteps: 5,
      stepStatus: JSON.stringify({ '1': 'completed', '2': 'running', '3': 'pending', '3b': 'pending', '4': 'pending', '5': 'pending' }),
      progress: 17,
      startedAt: new Date('2026-01-01T00:00:00Z'),
      createdAt: new Date('2026-01-01T00:00:00Z'),
      completedAt: new Date('2026-01-01T00:05:00Z'),
      step1ResearchJson: JSON.stringify({ businessType: 'Independent restaurant' }),
      step2GapsJson: null,
      step3MatchJson: null,
      step3bStrategyJson: null,
      step4PitchJson: null,
      step5EmailJson: null,
      outreachMessageId: null,
      overallScore: null,
      temperature: null,
      error: 'gap provider down',
    } as never);

    const view = await getLatestPipelineForLead('lead-pipe-1', 'user-pipe-1');

    expect(view).not.toBeNull();
    expect(view!.status).toBe('failed');
    expect(view!.error).toBe('gap provider down');
    expect(view!.stepStatus['1']).toBe('completed'); // partial state visible
    expect(view!.stepStatus['2']).toBe('running');
    expect(view!.progress).toBe(17);
    expect(view!.research).toEqual({ businessType: 'Independent restaurant' });
    expect(typeof view!.createdAt).toBe('string'); // serialized timestamps
  });
});
