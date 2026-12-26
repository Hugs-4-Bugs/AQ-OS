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
    expect(state.memoryFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: 'run-a', userId: 'user-b' },
    }));
    expect(state.approvalFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { runId: 'run-a', userId: 'user-b' },
    }));
  });
});
