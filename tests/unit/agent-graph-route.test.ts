import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockAgentFindFirst = vi.hoisted(() => vi.fn());
const mockWorkflowFindFirst = vi.hoisted(() => vi.fn());
const mockLeadFindFirst = vi.hoisted(() => vi.fn());
const mockExecuteAgentGraph = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-1' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    agent: { findFirst: mockAgentFindFirst },
    workflowExecution: { findFirst: mockWorkflowFindFirst },
    lead: { findFirst: mockLeadFindFirst },
  },
}));

vi.mock('@/lib/ai/agent-runtime', () => ({
  runAgent: vi.fn(),
}));

vi.mock('@/lib/ai/agent-orchestrator', () => ({
  executeAgentGraph: mockExecuteAgentGraph,
}));

import { POST } from '@/app/api/agents/[id]/run/route';

function makeRequest(body: unknown) {
  return new NextRequest('http://localhost/api/agents/agent-1/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const validTask = {
  id: 'research',
  name: 'Research',
  role: 'researcher',
  basePrompt: 'Research this objective.',
  modelStrategy: 'SINGLE',
  models: [{ provider: 'z-ai', model: 'glm-4.6' }],
};

describe('POST /api/agents/[id]/run — graph mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentFindFirst.mockResolvedValue({ id: 'agent-1' });
    mockWorkflowFindFirst.mockResolvedValue(null);
    mockLeadFindFirst.mockResolvedValue(null);
    mockExecuteAgentGraph.mockResolvedValue({
      success: true,
      agents: [],
      durationMs: 1,
      correlationId: 'graph-test',
      skippedTaskIds: [],
    });
  });

  it('exposes graph execution only through an active agent owned by the caller', async () => {
    mockAgentFindFirst.mockResolvedValue(null);
    const response = await POST(makeRequest({ mode: 'graph', tasks: [validTask] }), {
      params: Promise.resolve({ id: 'agent-foreign' }),
    });
    expect(response.status).toBe(404);
    expect(mockExecuteAgentGraph).not.toHaveBeenCalled();
  });

  it('runs bounded graph tasks with server-derived user context and ignores caller runId', async () => {
    const response = await POST(makeRequest({
      mode: 'graph',
      tasks: [validTask],
      runId: 'foreign-run-id',
    }), { params: Promise.resolve({ id: 'agent-1' }) });

    expect(response.status).toBe(200);
    expect(mockExecuteAgentGraph).toHaveBeenCalledTimes(1);
    const [, context] = mockExecuteAgentGraph.mock.calls[0];
    expect(context.parent.userId).toBe('user-1');
    expect(context.parent.executionId).toEqual(expect.any(String));
    expect(context.parent.runId).toBeUndefined();
    expect(context.parent.leadId).toBeNull();
    expect(context.agentConcurrency).toBeUndefined();
  });

  it('rejects a workflow execution ID owned by another user', async () => {
    const response = await POST(makeRequest({
      mode: 'graph',
      tasks: [validTask],
      executionId: 'foreign-execution',
    }), { params: Promise.resolve({ id: 'agent-1' }) });

    expect(response.status).toBe(404);
    expect(mockWorkflowFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'foreign-execution', userId: 'user-1' },
    }));
    expect(mockExecuteAgentGraph).not.toHaveBeenCalled();
  });

  it('rejects a lead ID not owned by the caller', async () => {
    const response = await POST(makeRequest({
      mode: 'graph',
      tasks: [validTask],
      leadId: 'foreign-lead',
    }), { params: Promise.resolve({ id: 'agent-1' }) });

    expect(response.status).toBe(404);
    expect(mockLeadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'foreign-lead', userId: 'user-1' },
    }));
    expect(mockExecuteAgentGraph).not.toHaveBeenCalled();
  });

  it('rejects duplicate task IDs and unknown dependencies before execution', async () => {
    const duplicate = await POST(makeRequest({
      mode: 'graph',
      tasks: [validTask, validTask],
    }), { params: Promise.resolve({ id: 'agent-1' }) });
    expect(duplicate.status).toBe(400);

    const unknownDependency = await POST(makeRequest({
      mode: 'graph',
      tasks: [{ ...validTask, dependsOn: ['missing-task'] }],
    }), { params: Promise.resolve({ id: 'agent-1' }) });
    expect(unknownDependency.status).toBe(400);
    expect(mockExecuteAgentGraph).not.toHaveBeenCalled();
  });

  it('bounds combined prompt size and rejects non-object request bodies', async () => {
    const oversized = await POST(makeRequest({
      mode: 'graph',
      tasks: Array.from({ length: 3 }, (_, i) => ({
        ...validTask,
        id: `task-${i}`,
        basePrompt: 'x'.repeat(9000),
      })),
    }), { params: Promise.resolve({ id: 'agent-1' }) });
    expect(oversized.status).toBe(413);

    const invalidBody = await POST(makeRequest(null), {
      params: Promise.resolve({ id: 'agent-1' }),
    });
    expect(invalidBody.status).toBe(400);
  });
});
