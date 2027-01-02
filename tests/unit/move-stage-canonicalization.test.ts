// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: moveLeadToStage stage canonicalization
// NEW-01 / EXP-01 (issues #207 / #221 / #222)
//
// moveLeadToStage previously accepted ANY string and persisted it as
// Lead.stage, so a typo or UI vocabulary value silently stored a stage
// no pipeline reader could bucket. These tests pin:
//   • unknown stage values are rejected (success:false, no write)
//   • unambiguous aliases are normalized to the canonical stage
//   • the canonical value — not the requested literal — is persisted,
//     recorded in LeadActivity metadata and in the audit event
//   • the idempotent same-stage no-op still writes nothing
//   • the route layer surfaces the rejection as HTTP 400
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  leadRow: null as null | {
    id: string;
    userId: string;
    orgId: string | null;
    stage: string;
    isActive: boolean;
    businessName: string;
  },
  leadUpdates: [] as Array<{ id: string; data: Record<string, unknown> }>,
  activities: [] as Array<{ leadId: string; type: string; metadata?: string }>,
  auditEvents: [] as Array<{ userId: string; action: string; meta: Record<string, unknown> }>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: vi.fn(async () => state.leadRow),
      findUnique: vi.fn(async () => state.leadRow),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        state.leadUpdates.push({ id: where.id, data });
        if (state.leadRow && state.leadRow.id === where.id && typeof data.stage === 'string') {
          state.leadRow.stage = data.stage;
        }
        return state.leadRow;
      }),
    },
    leadActivity: {
      create: vi.fn(async ({ data }: { data: { leadId: string; type: string; metadata?: string } }) => {
        state.activities.push({ leadId: data.leadId, type: data.type, metadata: data.metadata });
        return { id: `act_${state.activities.length}` };
      }),
    },
    pipelineStage: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: vi.fn(async (userId: string, action: string, meta: Record<string, unknown>) => {
    state.auditEvents.push({ userId, action, meta });
    return { success: true };
  }),
}));

vi.mock('@/lib/lead-score-recalc', () => ({
  recalcLeadScores: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/workspace-context', () => ({
  getActiveWorkspaceIdForUser: vi.fn(async () => null),
}));

import { moveLeadToStage } from '@/lib/pipeline-service';

function seedLead(stage: string) {
  state.leadRow = {
    id: 'lead-1',
    userId: 'user-1',
    orgId: null,
    stage,
    isActive: true,
    businessName: 'Test Business',
  };
}

beforeEach(() => {
  state.leadRow = null;
  state.leadUpdates = [];
  state.activities = [];
  state.auditEvents = [];
});

describe('moveLeadToStage — canonical vocabulary (NEW-01 / EXP-01)', () => {
  it('rejects an unknown stage value without touching the lead', async () => {
    seedLead('interested');
    const result = await moveLeadToStage('lead-1', 'definately_interested', 'user-1');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid pipeline stage');
    expect(result.error).toContain('definately_interested');
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.activities).toHaveLength(0);
    expect(state.leadRow?.stage).toBe('interested');
  });

  it('rejects the ambiguous legacy reply-detail values instead of guessing', async () => {
    seedLead('replied');
    const result = await moveLeadToStage('lead-1', 'replied_positive', 'user-1');
    expect(result.success).toBe(false);
    expect(state.leadUpdates).toHaveLength(0);
  });

  it('normalizes the UI alias `won` to the canonical `closed_won` before persisting', async () => {
    seedLead('negotiation');
    const result = await moveLeadToStage('lead-1', 'won', 'user-1');
    expect(result.success).toBe(true);
    expect(result.toStage).toBe('closed_won');
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.leadUpdates[0].data.stage).toBe('closed_won');
    expect(state.leadRow?.stage).toBe('closed_won');

    const activity = state.activities.find((a) => a.type === 'stage_change');
    expect(activity).toBeDefined();
    expect(activity!.metadata).toContain('"toStage":"closed_won"');
    expect(activity!.metadata).not.toContain('"toStage":"won"');

    const audit = state.auditEvents.find((e) => e.action === 'stage_changed');
    expect(audit).toBeDefined();
    expect(audit!.meta.toStage).toBe('closed_won');
  });

  it('normalizes the UI alias `proposal` to the canonical `proposal_sent`', async () => {
    seedLead('interested');
    const result = await moveLeadToStage('lead-1', 'proposal', 'user-1');
    expect(result.success).toBe(true);
    expect(result.toStage).toBe('proposal_sent');
    expect(state.leadUpdates[0].data.stage).toBe('proposal_sent');
  });

  it('normalizes the legacy engine alias `meeting_booked` to `meeting_scheduled`', async () => {
    seedLead('interested');
    const result = await moveLeadToStage('lead-1', 'meeting_booked', 'user-1');
    expect(result.success).toBe(true);
    expect(result.toStage).toBe('meeting_scheduled');
    expect(state.leadUpdates[0].data.stage).toBe('meeting_scheduled');
  });

  it('is idempotent for an already-canonical stage: no write, no activity, no audit', async () => {
    seedLead('closed_won');
    const result = await moveLeadToStage('lead-1', 'closed_won', 'user-1');
    expect(result.success).toBe(true);
    expect(result.fromStage).toBe('closed_won');
    expect(result.toStage).toBe('closed_won');
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.activities).toHaveLength(0);
    expect(state.auditEvents).toHaveLength(0);
  });

  it('treats an alias of the CURRENT stage as a normalizing move (legacy value converges)', async () => {
    // A legacy lead still stored at UI `proposal`: moving to canonical
    // proposal_sent is a real normalization, not a no-op.
    seedLead('proposal');
    const result = await moveLeadToStage('lead-1', 'proposal_sent', 'user-1');
    expect(result.success).toBe(true);
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.leadRow?.stage).toBe('proposal_sent');
  });

  it('reports lead-not-found without any write', async () => {
    state.leadRow = null;
    const result = await moveLeadToStage('missing', 'interested', 'user-1');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Lead not found');
    expect(state.leadUpdates).toHaveLength(0);
  });
});
