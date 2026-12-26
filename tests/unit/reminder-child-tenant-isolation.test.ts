import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  user: { id: 'member-user', orgId: 'workspace-a' } as { id: string; orgId: string | null },
  leadFindUnique: vi.fn(),
  reminderUpdateMany: vi.fn(),
  reminderFindFirst: vi.fn(),
  leadUpdate: vi.fn(),
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler(state.user)),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findUnique: state.leadFindUnique,
      update: state.leadUpdate,
    },
    followUpReminder: {
      updateMany: state.reminderUpdateMany,
      findFirst: state.reminderFindFirst,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: (
    lead: { userId: string | null; orgId: string | null },
    user: { id: string; orgId: string | null }
  ) => lead.userId === user.id ||
    (!!user.orgId && !!lead.orgId && lead.orgId === user.orgId),
}));

import { PATCH } from '@/app/api/leads/[id]/reminders/route';

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/leads/lead-1/reminders', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function routeParams() {
  return { params: Promise.resolve({ id: 'lead-1' }) };
}

describe('PATCH /api/leads/[id]/reminders — parent/child tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { id: 'member-user', orgId: 'workspace-a' };
    state.leadFindUnique.mockResolvedValue({
      id: 'lead-1',
      userId: 'lead-owner',
      orgId: 'workspace-a',
    });
    state.reminderUpdateMany.mockResolvedValue({ count: 1 });
    state.reminderFindFirst
      .mockResolvedValueOnce({
        id: 'reminder-1',
        leadId: 'lead-1',
        completed: true,
        message: 'Follow up',
      })
      .mockResolvedValueOnce(null);
    state.leadUpdate.mockResolvedValue({ id: 'lead-1' });
  });

  it('binds the reminder write and returned row to the lead in the URL', async () => {
    const response = await PATCH(
      makeRequest({ reminderId: 'reminder-1', completed: true }),
      routeParams()
    );

    expect(response.status).toBe(200);
    expect(state.reminderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'reminder-1', leadId: 'lead-1' },
      data: { completed: true },
    });
    expect(state.reminderFindFirst).toHaveBeenNthCalledWith(1, {
      where: { id: 'reminder-1', leadId: 'lead-1' },
    });
    expect(state.leadUpdate).toHaveBeenCalledWith({
      where: { id: 'lead-1' },
      data: { followUpAt: null },
    });
    await expect(response.json()).resolves.toMatchObject({
      id: 'reminder-1',
      leadId: 'lead-1',
      completed: true,
    });
  });

  it('does not modify a reminder that belongs to a different lead', async () => {
    state.reminderUpdateMany.mockResolvedValue({ count: 0 });

    const response = await PATCH(
      makeRequest({ reminderId: 'foreign-reminder', completed: true }),
      routeParams()
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Not authorized' });
    expect(state.reminderUpdateMany).toHaveBeenCalledWith({
      where: { id: 'foreign-reminder', leadId: 'lead-1' },
      data: { completed: true },
    });
    expect(state.reminderFindFirst).not.toHaveBeenCalled();
    expect(state.leadUpdate).not.toHaveBeenCalled();
  });

  it('does not attempt a reminder write when the parent lead is outside the caller workspace', async () => {
    state.leadFindUnique.mockResolvedValue({
      id: 'lead-1',
      userId: 'foreign-owner',
      orgId: 'workspace-b',
    });

    const response = await PATCH(
      makeRequest({ reminderId: 'reminder-1', completed: true }),
      routeParams()
    );

    expect(response.status).toBe(403);
    expect(state.reminderUpdateMany).not.toHaveBeenCalled();
    expect(state.reminderFindFirst).not.toHaveBeenCalled();
    expect(state.leadUpdate).not.toHaveBeenCalled();
  });

  it('does not treat two null organization IDs as shared access', async () => {
    state.user = { id: 'solo-user', orgId: null };
    state.leadFindUnique.mockResolvedValue({
      id: 'lead-1',
      userId: 'another-solo-user',
      orgId: null,
    });

    const response = await PATCH(
      makeRequest({ reminderId: 'reminder-1', completed: true }),
      routeParams()
    );

    expect(response.status).toBe(403);
    expect(state.reminderUpdateMany).not.toHaveBeenCalled();
  });
});
