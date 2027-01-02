import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { agentFindFirst, approvalFindMany } = vi.hoisted(() => ({
  agentFindFirst: vi.fn(),
  approvalFindMany: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-b' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    agent: { findFirst: agentFindFirst },
    agentApproval: { findMany: approvalFindMany },
  },
}));

import { GET } from '@/app/api/agents/[id]/approvals/route';

function makeRequest() {
  return new NextRequest('http://localhost/api/agents/agent-a/approvals');
}

describe('GET /api/agents/[id]/approvals tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agentFindFirst.mockResolvedValue({ id: 'agent-a' });
    approvalFindMany.mockResolvedValue([
      { id: 'approval-b', userId: 'user-b', agentId: 'agent-a', status: 'requested' },
    ]);
  });

  it('does not enumerate approvals for an agent owned by another user', async () => {
    agentFindFirst.mockResolvedValue(null);

    const response = await GET(makeRequest(), {
      params: Promise.resolve({ id: 'agent-a' }),
    });

    expect(response.status).toBe(404);
    expect(approvalFindMany).not.toHaveBeenCalled();
  });

  it('scopes pending approvals to the authenticated agent owner', async () => {
    const response = await GET(makeRequest(), {
      params: Promise.resolve({ id: 'agent-a' }),
    });

    expect(response.status).toBe(200);
    expect(agentFindFirst).toHaveBeenCalledWith({
      where: { id: 'agent-a', userId: 'user-b' },
      select: { id: true },
    });
    expect(approvalFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { agentId: 'agent-a', userId: 'user-b', status: 'requested' },
    }));

    const payload = await response.json();
    expect(payload.approvals).toEqual([
      { id: 'approval-b', userId: 'user-b', agentId: 'agent-a', status: 'requested' },
    ]);
  });
});
