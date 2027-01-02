import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  reportFindUnique: vi.fn(),
  reportDelete: vi.fn(),
  reportDeleteMany: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => Promise<unknown>) =>
    handler({ id: 'user-b' }),
}));

vi.mock('@/lib/db', () => ({
  db: {
    report: {
      findUnique: state.reportFindUnique,
      delete: state.reportDelete,
      deleteMany: state.reportDeleteMany,
    },
  },
}));

import { DELETE } from '@/app/api/reports/[id]/route';

function makeRequest() {
  return new NextRequest('http://localhost/api/reports/report-a', { method: 'DELETE' });
}

function routeParams() {
  return { params: Promise.resolve({ id: 'report-a' }) };
}

describe('DELETE /api/reports/[id] tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.reportFindUnique.mockResolvedValue({
      id: 'report-a',
      userId: 'user-b',
      name: 'My report',
    });
    state.reportDelete.mockResolvedValue({ id: 'report-a' });
    state.reportDeleteMany.mockResolvedValue({ count: 1 });
  });

  it('does not delete a report owned by another user', async () => {
    state.reportFindUnique.mockResolvedValue({
      id: 'report-a',
      userId: 'user-a',
      name: 'Another users report',
    });

    const response = await DELETE(makeRequest(), routeParams());

    expect(response.status).toBe(403);
    expect(state.reportDeleteMany).not.toHaveBeenCalled();
    expect(state.reportDelete).not.toHaveBeenCalled();
  });

  it('includes the authenticated owner in the actual delete predicate', async () => {
    const response = await DELETE(makeRequest(), routeParams());

    expect(response.status).toBe(200);
    expect(state.reportDeleteMany).toHaveBeenCalledWith({
      where: { id: 'report-a', userId: 'user-b' },
    });
    expect(state.reportDelete).not.toHaveBeenCalled();
  });

  it('does not delete if ownership changes after the initial authorization read', async () => {
    state.reportDeleteMany.mockResolvedValue({ count: 0 });

    const response = await DELETE(makeRequest(), routeParams());

    expect(response.status).toBe(404);
    expect(state.reportDeleteMany).toHaveBeenCalledWith({
      where: { id: 'report-a', userId: 'user-b' },
    });
    expect(state.reportDelete).not.toHaveBeenCalled();
  });
});
