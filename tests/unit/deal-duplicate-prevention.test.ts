// AcquisitionOS — Unit Tests: NEW-01 #222 / EXP-01 cross-stage invariant
// "retries must not duplicate … proposals": POST /api/leads/[id]/deals must
// refuse to create a second OPEN deal for a lead (409 with the existing
// deal id), while a terminal (accepted/rejected) deal never blocks a new
// proposal, and no AI call happens on the refused path.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const state: {
  leadRow: Record<string, unknown> | null;
  openDeal: Record<string, unknown> | null;
  createdDeals: Array<Record<string, unknown>>;
} = { leadRow: null, openDeal: null, createdDeals: [] };

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: vi.fn(() => true),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_req: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'user-1', orgId: null, name: 'Tester', email: 't@t.local', role: 'user' })),
}));

const aiCompletion = vi.hoisted(() => vi.fn(async () => ({
  success: true,
  content: 'PROPOSAL — test content',
  provider: 'z-ai',
})));

vi.mock('@/lib/ai/ai-provider', () => ({
  executeAICompletion: aiCompletion,
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.leadRow && state.leadRow.id === where.id ? state.leadRow : null
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        if (state.leadRow) state.leadRow = { ...state.leadRow, ...data };
        return state.leadRow;
      }),
    },
    deal: {
      findFirst: vi.fn(async () => state.openDeal),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const deal = { id: `deal_${state.createdDeals.length + 1}`, ...data };
        state.createdDeals.push(deal);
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

const auth = { id: 'user-1', orgId: null, name: 'Tester', email: 't@t.local', role: 'user' } as never;

describe('POST /api/leads/[id]/deals — duplicate-proposal guard (NEW-01 #222)', () => {
  beforeEach(() => {
    state.leadRow = {
      id: 'lead-1',
      userId: 'user-1',
      orgId: null,
      stage: 'meeting_completed',
      businessName: 'Acme Dental',
      communications: [],
    };
    state.openDeal = null;
    state.createdDeals = [];
    aiCompletion.mockClear();
  });

  it('creates a deal when no open deal exists (guard passes)', async () => {
    const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) } as never);
    expect(res.status).toBe(201);
    expect(state.createdDeals).toHaveLength(1);
    expect(aiCompletion).toHaveBeenCalledTimes(1);
  });

  it('refuses a second OPEN deal with 409 and never calls the AI (no spend on a refused duplicate)', async () => {
    state.openDeal = { id: 'deal_open', status: 'negotiating', createdAt: new Date().toISOString() };
    const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) } as never);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; existingDealId: string; existingDealStatus: string };
    expect(body.existingDealId).toBe('deal_open');
    expect(body.existingDealStatus).toBe('negotiating');
    expect(body.error).toContain('duplicate proposal was not created');
    expect(aiCompletion).not.toHaveBeenCalled();
    expect(state.createdDeals).toHaveLength(0);
  });

  it('refuses on every open status (draft/sent/viewed/negotiating)', async () => {
    for (const status of ['draft', 'sent', 'viewed', 'negotiating']) {
      state.openDeal = { id: `deal_${status}`, status, createdAt: new Date().toISOString() };
      const res = await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) } as never);
      expect(res.status, `status ${status} should 409`).toBe(409);
    }
    expect(state.createdDeals).toHaveLength(0);
  });

  it('a terminal deal (accepted/rejected) does NOT block a new proposal', async () => {
    // The guard's where-clause only matches open statuses; the mock returns
    // whatever the repository would: null when the only deal is terminal.
    // Simulate by leaving openDeal null while asserting the guard's query
    // filters to open statuses only.
    const findFirstMock = (await import('@/lib/db')).db.deal.findFirst as unknown as {
      mock: { calls: Array<[{ where: { status: { in: string[] } } }]> };
    };
    await POST(buildRequest(), { params: Promise.resolve({ id: 'lead-1' }) } as never);
    const call = findFirstMock.mock.calls.at(-1);
    expect(call?.[0].where.status.in).toEqual(['draft', 'sent', 'viewed', 'negotiating']);
    expect(call?.[0].where.status.in).not.toContain('accepted');
    expect(call?.[0].where.status.in).not.toContain('rejected');
  });
});
