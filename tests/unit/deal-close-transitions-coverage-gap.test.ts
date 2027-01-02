// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Deal close-transition coverage-gap tests
// NEW-01 / EXP-01.4 (issues #221, #222)
//
// Issue #221 requires the Proposal/Close stages to cover BOTH the Won and
// Lost transitions with ownership, editable context-grounded proposals,
// and close history. Existing coverage:
//   • accepted → closed_won: tests/e2e/twelve-stage-lifecycle.test.ts
//     (STAGE 12) and tests/unit/deal-child-tenant-isolation.test.ts.
// These unit tests pin the REMAINING close-stage contracts of
// PATCH /api/deals/[id]:
//
//   • rejected → lead `closed_lost` (the honest Lost transition) with
//     the full close history (stage_change activity + deal_status_changed
//     audit + notification);
//   • negotiating only advances a lead that is not already further ahead
//     (no contradictory downgrade of proposal_sent/closed stages);
//   • replaying the same status is a no-op (idempotent close — no
//     duplicate activity/audit/notification);
//   • the AI-generated proposal stays EDITABLE (proposalContent, price,
//     scope) through the owner-scoped update path;
//   • unknown statuses are rejected with 400.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  user: { id: 'lead-owner', orgId: null } as { id: string; orgId: string | null },
  deals: [] as Array<Record<string, unknown>>,
  dealUpdates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  leadUpdates: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  activities: [] as Array<Record<string, unknown>>,
  audits: [] as Array<Record<string, unknown>>,
  notifications: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (_req: unknown, handler: (user: unknown) => Promise<unknown>) => handler(state.user)
  ),
}));

vi.mock('@/lib/db', () => ({
  db: {
    deal: {
      // First call returns the pre-update deal; the post-update re-read
      // returns the same shape with the patched status.
      findFirst: vi.fn(async () => state.deals.at(-1) ?? null),
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        state.dealUpdates.push(args);
        state.deals.push({ ...(state.deals.at(-1) as Record<string, unknown>), ...args.data });
        return { count: 1 };
      }),
    },
    lead: {
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        state.leadUpdates.push(args);
        return { count: 1 };
      }),
    },
    leadActivity: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.activities.push(data);
        return data;
      }),
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({
  logAuditEvent: vi.fn(async (userId: string, action: string, details: Record<string, unknown>) => {
    state.audits.push({ userId, action, details });
  }),
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: vi.fn(async (args: Record<string, unknown>) => {
    state.notifications.push(args);
    return {};
  }),
}));

// The route lazily imports the webhook emitters on accepted/rejected —
// never-throw by contract; keep them inert here.
vi.mock('@/lib/webhooks/event-emitters', () => ({
  emitDealWon: vi.fn(async () => {}),
  emitDealLost: vi.fn(async () => {}),
}));

import { PATCH } from '@/app/api/deals/[id]/route';

function seedDeal(over: Partial<{ status: string; leadStage: string }> = {}) {
  const { status = 'sent', leadStage = 'interested' } = over;
  state.deals.length = 0; // the stack: [current deal]
  state.deals.push({
    id: 'deal-1',
    leadId: 'lead-1',
    status,
    proposalContent: 'PROPOSAL — original AI content',
    lead: {
      id: 'lead-1',
      userId: 'lead-owner',
      orgId: null,
      stage: leadStage,
      businessName: 'Cavalier Restaurant',
      ownerName: 'Meera',
      niche: 'Restaurant',
      country: 'India',
      city: 'Pune',
      email: 'owner@cavalier.example',
      phone: null,
    },
  });
}

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/deals/deal-1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const routeParams = () => ({ params: Promise.resolve({ id: 'deal-1' }) });

beforeEach(() => {
  state.dealUpdates.length = 0;
  state.leadUpdates.length = 0;
  state.activities.length = 0;
  state.audits.length = 0;
  state.notifications.length = 0;
  state.user = { id: 'lead-owner', orgId: null };
});

describe('PATCH /api/deals/[id] — rejected → closed_lost with full close history (#221)', () => {
  it('moves the lead to closed_lost and records activity + audit + notification', async () => {
    seedDeal({ status: 'sent', leadStage: 'negotiation' });

    const res = await PATCH(makeRequest({ status: 'rejected' }), routeParams());
    expect(res.status).toBe(200);

    // Lead stage → canonical closed_lost, scoped to the owner.
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.leadUpdates[0].data).toMatchObject({ stage: 'closed_lost' });
    expect(state.leadUpdates[0].where).toMatchObject({ id: 'lead-1', userId: 'lead-owner' });

    // Close history: stage_change activity + tamper-evident audit + notification.
    expect(state.activities).toHaveLength(1);
    expect(state.activities[0].type).toBe('stage_change');
    const activityMeta = JSON.parse(state.activities[0].metadata as string);
    expect(activityMeta).toMatchObject({ dealId: 'deal-1', fromStatus: 'sent', toStatus: 'rejected' });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0].action).toBe('deal_status_changed');
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].type).toBe('deal_rejected');
  });
});

describe('PATCH /api/deals/[id] — negotiating advance guard (#221)', () => {
  it('advances an early-stage lead to negotiation', async () => {
    seedDeal({ status: 'sent', leadStage: 'interested' });
    const res = await PATCH(makeRequest({ status: 'negotiating' }), routeParams());
    expect(res.status).toBe(200);
    expect(state.leadUpdates).toHaveLength(1);
    expect(state.leadUpdates[0].data).toMatchObject({ stage: 'negotiation' });
  });

  it('does NOT downgrade a lead already at proposal_sent', async () => {
    seedDeal({ status: 'sent', leadStage: 'proposal_sent' });
    const res = await PATCH(makeRequest({ status: 'negotiating' }), routeParams());
    expect(res.status).toBe(200);
    expect(state.leadUpdates).toHaveLength(0); // no contradictory stage write
  });
});

describe('PATCH /api/deals/[id] — idempotent replay of a close decision (#222)', () => {
  it('replaying the same status writes no second activity/audit/notification', async () => {
    seedDeal({ status: 'accepted', leadStage: 'closed_won' }); // already closed

    const res = await PATCH(makeRequest({ status: 'accepted', finalPrice: 2400 }), routeParams());
    expect(res.status).toBe(200);
    expect(state.activities).toHaveLength(0); // no duplicate history
    expect(state.audits).toHaveLength(0);
    expect(state.notifications).toHaveLength(0);
    expect(state.leadUpdates).toHaveLength(0); // stage already closed_won
  });
});

describe('PATCH /api/deals/[id] — editable context-grounded proposal (#221)', () => {
  it('persists edits to the proposal content, price and scope through the owner-scoped path', async () => {
    seedDeal({ status: 'draft', leadStage: 'proposal_sent' });

    const res = await PATCH(
      makeRequest({
        proposalContent: 'PROPOSAL — edited by the owner after review',
        finalPrice: 2100,
        projectScope: 'Rebuild with booking flow + SEO fixes',
        notes: 'Client asked for a phased rollout',
      }),
      routeParams()
    );
    expect(res.status).toBe(200);

    expect(state.dealUpdates).toHaveLength(1);
    const { where, data } = state.dealUpdates[0];
    // Ownership predicate re-applied in the mutation itself.
    expect(where).toEqual({ id: 'deal-1', lead: { userId: 'lead-owner' } });
    expect(data.proposalContent).toContain('edited by the owner');
    expect(data.finalPrice).toBe(2100);
    expect(data.projectScope).toContain('booking flow');
    expect(data.notes).toContain('phased rollout');
    // Editing a draft proposal does not touch the lead stage.
    expect(state.leadUpdates).toHaveLength(0);
  });
});

describe('PATCH /api/deals/[id] — validation (#221)', () => {
  it('rejects an unknown status with 400 and no writes', async () => {
    seedDeal({ status: 'draft' });
    const res = await PATCH(makeRequest({ status: 'definitely_accepted' }), routeParams());
    expect(res.status).toBe(400);
    expect(state.dealUpdates).toHaveLength(0);
    expect(state.leadUpdates).toHaveLength(0);
    expect(state.activities).toHaveLength(0);
  });
});
