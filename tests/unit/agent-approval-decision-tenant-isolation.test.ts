import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  approvalFindUnique: vi.fn(),
  approvalUpdateMany: vi.fn(),
  approvalUpdate: vi.fn(),
  agentFindFirst: vi.fn(),
  runFindFirst: vi.fn(),
  runUpdateMany: vi.fn(),
  invokeTool: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => Promise<unknown>) =>
    handler({ id: 'user-b' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    agentApproval: {
      findUnique: state.approvalFindUnique,
      updateMany: state.approvalUpdateMany,
      update: state.approvalUpdate,
    },
    agent: { findFirst: state.agentFindFirst },
    agentRun: {
      findFirst: state.runFindFirst,
      updateMany: state.runUpdateMany,
    },
  },
}));

vi.mock('@/lib/ai/agent-authz', () => ({
  authorizeAndInvokeTool: state.invokeTool,
}));

vi.mock('@/lib/logger', () => ({
  debug: vi.fn(),
}));

import { POST } from '@/app/api/agents/approvals/[id]/decide/route';

function makeRequest() {
  return new NextRequest('http://localhost/api/agents/approvals/approval-a/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'reject' }),
  });
}

function routeParams() {
  return { params: Promise.resolve({ id: 'approval-a' }) };
}

describe('POST /api/agents/approvals/[id]/decide tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.approvalFindUnique.mockResolvedValue({
      id: 'approval-a',
      userId: 'user-b',
      agentId: 'agent-a',
      runId: 'run-a',
      status: 'requested',
      input: '{}',
      toolName: 'email.send',
    });
    state.agentFindFirst.mockResolvedValue({ id: 'agent-a', userId: 'user-b', orgId: null });
    state.runFindFirst.mockResolvedValue({ id: 'run-a' });
    state.approvalUpdateMany.mockResolvedValue({ count: 1 });
    state.runUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('rejects an approval whose parent agent is not owned by the authenticated user', async () => {
    state.agentFindFirst.mockResolvedValue(null);

    const response = await POST(makeRequest(), routeParams());

    expect(response.status).toBe(404);
    expect(state.agentFindFirst).toHaveBeenCalledWith({
      where: { id: 'agent-a', userId: 'user-b' },
    });
    expect(state.approvalUpdateMany).not.toHaveBeenCalled();
    expect(state.runUpdateMany).not.toHaveBeenCalled();
    expect(state.invokeTool).not.toHaveBeenCalled();
  });

  it('rejects an approval row owned by another user', async () => {
    state.approvalFindUnique.mockResolvedValue({
      id: 'approval-a',
      userId: 'user-a',
      agentId: 'agent-a',
      runId: 'run-a',
      status: 'requested',
      input: '{}',
      toolName: 'email.send',
    });

    const response = await POST(makeRequest(), routeParams());

    expect(response.status).toBe(403);
    expect(state.agentFindFirst).not.toHaveBeenCalled();
    expect(state.approvalUpdateMany).not.toHaveBeenCalled();
  });

  it('uses owner, agent and run predicates for approval and run state changes', async () => {
    const response = await POST(makeRequest(), routeParams());

    expect(response.status).toBe(200);
    expect(state.runFindFirst).toHaveBeenCalledWith({
      where: { id: 'run-a', agentId: 'agent-a', userId: 'user-b' },
      select: { id: true },
    });
    expect(state.approvalUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'approval-a',
        userId: 'user-b',
        agentId: 'agent-a',
        runId: 'run-a',
        status: 'requested',
      },
    }));
    expect(state.runUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'run-a',
        agentId: 'agent-a',
        userId: 'user-b',
        status: 'paused_awaiting_approval',
      },
    }));
  });
});
