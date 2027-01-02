import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  membership: null as null | { id: string },
  orgComparison: vi.fn(),
  teamComparison: vi.fn(),
  allBenchmarks: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'former-member', orgId: null })),
}));

vi.mock('@/lib/db', () => ({
  db: {
    orgMember: { findFirst: vi.fn(async (args: { where?: { status?: string } }) => args.where?.status === 'active' ? state.membership : { id: 'historical-membership' }) },
  },
}));

vi.mock('@/lib/benchmarking-engine', () => ({
  getBenchmarks: vi.fn(),
  generateAllBenchmarks: state.allBenchmarks,
  generateOrgComparison: state.orgComparison,
  generateTeamComparison: state.teamComparison,
  generateScoreComparison: vi.fn(),
  generatePricingComparison: vi.fn(),
  generateSEOComparison: vi.fn(),
}));

import { POST } from '@/app/api/analytics/benchmarks/route';

beforeEach(() => {
  vi.clearAllMocks();
  state.membership = null;
  state.orgComparison.mockResolvedValue([]);
  state.teamComparison.mockResolvedValue([]);
  state.allBenchmarks.mockResolvedValue([]);
});

describe('POST /api/analytics/benchmarks active membership enforcement', () => {
  it('rejects a suspended or historical membership when a former member supplies orgId', async () => {
    state.membership = null;
    const response = await POST(new NextRequest('http://localhost/api/analytics/benchmarks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'org_comparison', orgId: 'workspace-a' }),
    }));
    expect(response.status).toBe(403);
    expect(state.orgComparison).not.toHaveBeenCalled();
  });

  it('allows a current active member to generate their own workspace comparison', async () => {
    state.membership = { id: 'active-membership' };
    const response = await POST(new NextRequest('http://localhost/api/analytics/benchmarks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'org_comparison', orgId: 'workspace-a' }),
    }));
    expect(response.status).toBe(200);
    expect(state.orgComparison).toHaveBeenCalledWith('former-member', 'workspace-a');
  });
});
