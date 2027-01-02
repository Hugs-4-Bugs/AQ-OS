// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workflow executor move-step stage validation (NEW-01)
// issues #207, #222
//
// Regression coverage for the unguarded stage write in the legacy
// workflow executor: `move_to_stage`/`move_lead_stage` previously
// persisted whatever targetStage the saved workflow config carried
// (the builder UI even offered ambiguous legacy values), producing
// stage values no board column or reader resolves. The step now
// validates and normalizes through the canonical vocabulary — the
// same contract as POST move-stage and workflow-actions.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  updates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
  activities: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        state.updates.push(args);
        return { id: args.where.id, ...args.data };
      }),
    },
    leadActivity: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.activities.push(args.data);
        return { id: 'act-1' };
      }),
    },
    workflowExecution: { findUnique: vi.fn(), update: vi.fn() },
    workflowLog: { create: vi.fn(async () => ({})) },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: vi.fn(async () => ({
    ok: true,
    lead: { id: 'lead-wf-1', userId: 'user-wf-1', stage: 'discovered' },
  })),
}));

vi.mock('@/lib/workflow-actions', () => ({ executeAction: vi.fn(async () => ({})) }));
vi.mock('@/lib/realtime-engine', () => ({ publishWorkflowEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/notification-service', () => ({ createNotificationOnce: vi.fn(async () => ({})) }));

import { executeStepAction } from '@/lib/workflow-executor';

const USER = 'user-wf-1';

function step(type: string, config: Record<string, unknown>) {
  return {
    id: 's1',
    type,
    title: 'Move stage',
    config,
  } as Parameters<typeof executeStepAction>[0];
}

beforeEach(() => {
  state.updates.length = 0;
  state.activities.length = 0;
});

describe('workflow move_to_stage — canonical validation (NEW-01)', () => {
  it('persists canonical target stages', async () => {
    const result = await executeStepAction(
      step('move_to_stage', { targetStage: 'contacted', leadId: 'lead-wf-1' }),
      {},
      USER
    );
    expect(result).toEqual({ leadId: 'lead-wf-1', previousStage: 'discovered', newStage: 'contacted' });
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0].data.stage).toBe('contacted');
    expect(JSON.parse(String(state.activities[0].metadata)).toStage).toBe('contacted');
  });

  it('normalizes unambiguous aliases (won → closed_won)', async () => {
    const result = await executeStepAction(
      step('move_to_stage', { targetStage: 'won', leadId: 'lead-wf-1' }),
      {},
      USER
    );
    expect(result.newStage).toBe('closed_won');
    expect(state.updates[0].data.stage).toBe('closed_won');
  });

  it('honors the move_lead_stage spelling and the legacy `stage` config key', async () => {
    await executeStepAction(
      step('move_lead_stage', { stage: 'meeting_scheduled', leadId: 'lead-wf-1' }),
      {},
      USER
    );
    expect(state.updates[0].data.stage).toBe('meeting_scheduled');
  });

  it('fails the step for ambiguous legacy values instead of persisting them', async () => {
    for (const bad of ['discussion', 'qualified', 'replied_positive']) {
      state.updates.length = 0;
      await expect(
        executeStepAction(step('move_to_stage', { targetStage: bad, leadId: 'lead-wf-1' }), {}, USER)
      ).rejects.toThrow(/Invalid target stage/);
      expect(state.updates).toHaveLength(0); // nothing persisted
    }
  });
});
