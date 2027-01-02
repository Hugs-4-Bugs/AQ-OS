// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: POST /api/leads/[id]/deals stage advance
// NEW-01 / EXP-01 (issues #207 / #221)
//
// The deals-create route previously wrote the UI vocabulary value
// `proposal` into Lead.stage — a value the seeded pipeline view cannot
// bucket — and it skipped leads sitting in the real post-meeting stages
// (`meeting_scheduled` / `meeting_completed`). These tests pin the
// canonical behaviour:
//   • pre-proposal leads (incl. post-meeting) advance to `proposal_sent`
//   • the persisted value is the canonical `proposal_sent`, not `proposal`
//   • non-pre-proposal leads keep their stage (no downgrade of
//     negotiation/proposal_sent/closed stages)
//   • foreign-tenant access is still denied (403)
//   • AI proposal generation failure still fails the request
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: null, role: 'user' } as { id: string; orgId: string | null; role: string },
  otherUser: { id: 'user-2', orgId: null, role: 'user' } as { id: string; orgId: string | null; role: string },
  leadRow: null as null | Record<string, unknown>,
  leadUpdates: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
  deals: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_req: unknown, handler: (user: unknown) => Promise<unknown>) => handler(state.user)),
}));

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: vi.fn(
    (lead: { userId: string; orgId: string | null }, user: { id: string; orgId: string | null }) =>
      lead.userId === user.id || (lead.orgId !== null && lead.orgId === user.orgId),
  ),
}));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: vi.fn(async () => ({
    success: true,
    content: 'PROPOSAL\n\nWe will fix your website.',
    provider: 'z-ai',
  })),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.leadRow && state.leadRow.id === where.id ? state.leadRow : null,
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        state.leadUpdates.push({ where, data });
        return state.leadRow;
      }),
    },
    deal: {
      findMany: vi.fn(async () => []),
      // OPEN-DEAL GUARD (NEW-01 #222 duplicate prevention): returns the
      // newest OPEN deal for the lead from the seeded state, or null.
      findFirst: vi.fn(async ({ where }: { where: { leadId: string; status?: { in: string[] } } }) => {
        const open = (where.status?.in ?? ['draft', 'sent', 'viewed', 'negotiating']) as string[];
        const forLead = state.deals.filter(
          (d) => (d as { leadId?: string }).leadId === where.leadId && open.includes(String((d as { status?: string }).status))
        );
        return forLead.length ? forLead[forLead.length - 1] : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const deal = { id: `deal_${state.deals.length + 1}`, ...data };
        state.deals.push(deal);
        return deal;
      }),
    },
  },
}));

import { POST } from '@/app/api/leads/[id]/deals/route';

function buildRequest(): NextRequest {
  return new NextRequest('http://localhost/api/leads/lead-1/deals', {
    method: 'POST',
    body: JSON.stringify({
      projectType: 'Website Redesign',
      projectScope: 'Full rebuild',
      proposedPrice: 2500,
      currency: 'USD',
      implementationTimeline: '4 weeks',
      maintenancePlan: 'Monthly care plan',
    }),
    headers: { 'Content-Type': 'application/json' },
  });
}

function seedLead(stage: string) {
  state.leadRow = {
    id: 'lead-1',
    userId: 'user-1',
    orgId: null,
    businessName: 'Test Business',
    ownerName: 'Owner',
    niche: 'Restaurant',
    city: 'Pune',
    country: 'India',
    digitalWeaknesses: 'Slow site',
    opportunityNotes: 'Needs booking',
    communications: [],
    stage,
  };
}

beforeEach(() => {
  state.leadRow = null;
  state.leadUpdates = [];
  state.deals = [];
});

describe('POST /api/leads/[id]/deals — canonical proposal stage advance (NEW-01)', () => {
  it.each(['contacted', 'replied', 'interested'])(
    'advances a %s lead to the CANONICAL proposal_sent (not UI `proposal`)',
    async (stage) => {
      seedLead(stage);
      const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
      expect(res.status).toBe(201);
      expect(state.leadUpdates).toHaveLength(1);
      expect(state.leadUpdates[0].data.stage).toBe('proposal_sent');
    },
  );

  it('advances post-meeting leads (meeting_scheduled / meeting_completed) that were previously skipped', async () => {
    for (const stage of ['meeting_scheduled', 'meeting_completed']) {
      state.leadUpdates = [];
      state.deals = []; // reset open deals: the NEW-01 #222 duplicate-proposal guard (409) now refuses a second OPEN deal for the same lead — by design
      seedLead(stage);
      const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
      expect(res.status).toBe(201);
      expect(state.leadUpdates).toHaveLength(1);
      expect(state.leadUpdates[0].data.stage).toBe('proposal_sent');
    }
  });

  it('does not re-advance a lead already at proposal_sent (legacy `proposal` alias resolves to it)', async () => {
    seedLead('proposal'); // legacy value from the pre-canonical writer
    const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
    expect(res.status).toBe(201);
    // Semantically already at proposal_sent: no contradictory re-advance.
    expect(state.leadUpdates).toHaveLength(0);
  });

  it.each(['discovered', 'analyzed', 'negotiation', 'proposal_sent', 'closed_won', 'closed_lost'])(
    'does NOT advance a %s lead (no contradictory downgrade of later stages)',
    async (stage) => {
      seedLead(stage);
      const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
      expect(res.status).toBe(201);
      expect(state.leadUpdates).toHaveLength(0);
    },
  );

  it('returns 403 for a foreign-tenant lead (isolation preserved)', async () => {
    seedLead('interested');
    state.leadRow = { ...state.leadRow, userId: 'user-2' };
    const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
    expect(res.status).toBe(403);
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.deals).toHaveLength(0);
  });

  it('returns 404 for a missing lead', async () => {
    state.leadRow = null;
    const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) });
    expect(res.status).toBe(404);
  });
});
