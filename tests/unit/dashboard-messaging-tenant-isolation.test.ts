import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  groupBy: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'member-a', orgId: 'workspace-a' })),
}));

vi.mock('@/lib/db', () => ({
  db: {
    conversation: {
      findMany: vi.fn().mockResolvedValue([]),
      groupBy: state.groupBy,
    },
    lead: { findMany: vi.fn().mockResolvedValue([]) },
    conversationMessage: { groupBy: vi.fn().mockResolvedValue([]) },
    emailAccount: { findMany: vi.fn().mockResolvedValue([]) },
    telegramConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    whatsappConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    messageTemplate: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import { GET } from '@/app/api/dashboard/messaging/route';

beforeEach(() => {
  vi.clearAllMocks();
  state.groupBy.mockResolvedValue([{ channel: 'gmail', _count: 2 }]);
});

describe('GET /api/dashboard/messaging tenant-scoped aggregates', () => {
  it('scopes channel counts to the authenticated workspace and the caller-owned leads', async () => {
    const response = await GET(new NextRequest('http://localhost/api/dashboard/messaging'));
    expect(response.status).toBe(200);
    expect(state.groupBy).toHaveBeenCalledWith({
      by: ['channel'],
      where: {
        lead: { OR: [{ userId: 'member-a' }, { orgId: 'workspace-a' }] },
        status: { not: 'archived' },
      },
      _count: true,
    });
  });
});
