import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  runFindFirst: vi.fn(),
  memoryFindMany: vi.fn(),
  approvalFindMany: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => Promise<unknown>) =>
    handler({ id: 'user-b' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    agentRun: { findFirst: state.runFindFirst },
    agentMemory: { findMany: state.memoryFindMany },
    agentApproval: { findMany: state.approvalFindMany },
  },
}));

import { GET } from '@/app/api/agents/[id]/runs/[runId]/route';

describe('GET /api/agents/[id]/runs/[runId] tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.runFindFirst.mockResolvedValue({ id: 'run-a', agentId: 'agent-a', userId: 'user-b' });
    state.memoryFindMany.mockResolvedValue([]);
    state.approvalFindMany.mockResolvedValue([]);
  });

  it('scopes both child collections by run and authenticated owner', async () => {
    const response = await GET(
      new NextRequest('http://localhost/api/agents/agent-a/runs/run-a'),
      { params: Promise.resolve({ id: 'agent-a', runId: 'run-a' }) }
    );

    expect(response.status).toBe(200);
    expect(state.runFindFirst).toHaveBeenCalledWith({
      where: { id: 'run-a', agentId: 'agent-a', userId: 'user-b' },
    });
    // AgentMemory is scoped by its agentId + runId fields (it has no userId).
    // The parent AgentRun lookup above already proves user-b owns this run.
    expect(state.memoryFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: 'run-a', agentId: 'agent-a' },
    }));
    expect(state.approvalFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: 'run-a', userId: 'user-b' },
    }));
  });

  it('does not fetch child memory or approvals when the requested run belongs to another user', async () => {
    state.runFindFirst.mockResolvedValue(null);

    const response = await GET(
      new NextRequest('http://localhost/api/agents/agent-a/runs/run-foreign'),
      { params: Promise.resolve({ id: 'agent-a', runId: 'run-foreign' }) }
    );

    expect(response.status).toBe(404);
    expect(state.memoryFindMany).not.toHaveBeenCalled();
    expect(state.approvalFindMany).not.toHaveBeenCalled();
  });
});
