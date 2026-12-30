// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — PATCH/PUT /api/leads/[id] stage canonicalization
// NEW-01 / EXP-01 (issues #207, #222)
//
// Regression coverage for the write-boundary unification: the lead
// update route previously validated `stage` against the UI column list
// (STAGE_ORDER), which REJECTED canonical lifecycle stages the writers
// persist (`interested`, `meeting_scheduled`, `proposal_sent`, …) while
// ACCEPTING ambiguous legacy values (`discussion`). The route now
// validates and normalizes through the canonical vocabulary — the same
// contract as POST /api/leads/[id]/move-stage.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; orgId: string | null },
  leadRow: null as null | {
    id: string;
    userId: string;
    orgId: string | null;
    businessName: string;
    stage: string;
  },
  updates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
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
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.leadRow;
        if (!row || row.id !== where.id) return null;
        return row;
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        state.updates.push(args);
        return { ...state.leadRow, ...args.data };
      }),
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn(async () => {}) }));

import { PATCH, PUT } from '@/app/api/leads/[id]/route';

const LEAD_ID = 'lead-stage-fix-1';
const OWNER_ID = 'user-owner-1';

function request(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof PATCH>[0];
}

function routeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  state.user = { id: OWNER_ID, orgId: null };
  state.leadRow = {
    id: LEAD_ID,
    userId: OWNER_ID,
    orgId: null,
    businessName: 'Stage Fix Co',
    stage: 'discovered',
  };
  state.updates.length = 0;
});

function resStatus(res: unknown): number {
  return (res as Response).status;
}

async function resJson(res: unknown): Promise<Record<string, unknown>> {
  return ((res as Response).json ? await (res as Response).json() : {}) as Record<string, unknown>;
}

describe('PATCH/PUT /api/leads/[id] — canonical stage vocabulary (NEW-01)', () => {
  it.each(['interested', 'meeting_scheduled', 'meeting_completed', 'proposal_sent', 'closed_won', 'closed_lost'])(
    'accepts canonical stage %s that the old UI-list validation rejected',
    async (stage) => {
      const res = await PATCH(request({ stage }), routeContext(LEAD_ID));
      expect(resStatus(res)).toBe(200);
      expect(state.updates).toHaveLength(1);
      expect(state.updates[0].data.stage).toBe(stage);
    }
  );

  it.each([
    ['proposal', 'proposal_sent'],
    ['won', 'closed_won'],
    ['lost', 'closed_lost'],
    ['meeting_booked', 'meeting_scheduled'],
  ])('normalizes unambiguous alias %s → %s on write', async (value, canonical) => {
    const res = await PATCH(request({ stage: value }), routeContext(LEAD_ID));
    expect(resStatus(res)).toBe(200);
    expect(state.updates[0].data.stage).toBe(canonical);
  });

  it.each(['discussion', 'replied_positive', 'awaiting_reply', 'qualified', 'definitely_not_a_stage'])(
    'rejects ambiguous/unknown stage %s with 400 INVALID_STAGE',
    async (stage) => {
      const res = await PATCH(request({ stage }), routeContext(LEAD_ID));
      expect(resStatus(res)).toBe(400);
      const body = await resJson(res);
      expect(body.code).toBe('INVALID_STAGE');
      expect(state.updates).toHaveLength(0); // nothing persisted
    }
  );

  it('PUT validates through the same canonical contract as PATCH', async () => {
    const ok = await PUT(request({ stage: 'interested' }), routeContext(LEAD_ID));
    expect(resStatus(ok)).toBe(200);
    expect(state.updates[0].data.stage).toBe('interested');

    state.updates.length = 0;
    const bad = await PUT(request({ stage: 'discussion' }), routeContext(LEAD_ID));
    expect(resStatus(bad)).toBe(400);
    expect(state.updates).toHaveLength(0);
  });

  it('leaves non-stage field updates untouched', async () => {
    const res = await PATCH(request({ businessName: 'Renamed Co' }), routeContext(LEAD_ID));
    expect(resStatus(res)).toBe(200);
    expect(state.updates[0].data.stage).toBeUndefined();
    expect(state.updates[0].data.businessName).toBe('Renamed Co');
  });
});
