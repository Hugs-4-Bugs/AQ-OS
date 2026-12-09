import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockFindMany = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => unknown) =>
    handler({ id: 'user-1' }),
}));

vi.mock('@/lib/db', () => ({
  db: { modelInvocation: { findMany: mockFindMany } },
}));

import { GET } from '@/app/api/integrations/ai-providers/executions/route';

function request(query = '') {
  return new NextRequest(`http://localhost/api/integrations/ai-providers/executions${query}`);
}

describe('GET /api/integrations/ai-providers/executions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([{
      id: 'mi-1',
      provider: 'openai',
      model: 'gpt-4o',
      role: 'analyst',
      status: 'COMPLETED',
      actionType: 'lead_analysis',
      attempt: 1,
      durationMs: 1200,
      tokensUsed: 300,
      createdAt: new Date('2026-12-09T05:00:00.000Z'),
      finishedAt: new Date('2026-12-09T05:00:01.200Z'),
    }]);
  });

  it('returns only the authenticated user model-run metadata and omits content', async () => {
    const response = await GET(request('?limit=20'));
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(data.executions).toHaveLength(1);
    expect(data.executions[0]).toMatchObject({
      id: 'mi-1', provider: 'openai', model: 'gpt-4o',
      status: 'COMPLETED', tokensUsed: 300,
    });
    expect(data.executions[0]).not.toHaveProperty('result');
    expect(data.executions[0]).not.toHaveProperty('error');
    expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-1' },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: expect.not.objectContaining({ result: true, error: true }),
    }));
  });

  it('clamps the requested limit and rejects invalid cursors', async () => {
    await GET(request('?limit=500'));
    expect(mockFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));

    mockFindMany.mockClear();
    const invalid = await GET(request('?before=not-a-date'));
    expect(invalid.status).toBe(400);
    expect(mockFindMany).not.toHaveBeenCalled();
  });
});
