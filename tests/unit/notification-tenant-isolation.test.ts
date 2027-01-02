import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  user: { id: 'user-b' },
  requireAuth: vi.fn(),
  notificationFindFirst: vi.fn(),
  notificationUpdate: vi.fn(),
  notificationUpdateMany: vi.fn(),
  notificationDelete: vi.fn(),
  notificationDeleteMany: vi.fn(),
  notificationCount: vi.fn(),
  auditLogCreate: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  requireAuth: state.requireAuth,
  AuthError: class AuthError extends Error {
    statusCode = 401;
  },
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: unknown, handler: (user: { id: string }) => Promise<unknown>) =>
    handler(state.user),
}));

vi.mock('@/lib/db', () => ({
  db: {
    notification: {
      findFirst: state.notificationFindFirst,
      update: state.notificationUpdate,
      updateMany: state.notificationUpdateMany,
      delete: state.notificationDelete,
      deleteMany: state.notificationDeleteMany,
      count: state.notificationCount,
    },
    auditLog: {
      create: state.auditLogCreate,
    },
  },
}));

vi.mock('@/lib/notification-service', () => ({
  publishNotificationCreated: vi.fn(),
}));

import { PATCH as patchNotification, DELETE as deleteNotification } from '@/app/api/notifications/[id]/route';
import { PATCH as patchNotificationReadAlias } from '@/app/api/notifications/[id]/read/route';
import { POST as markNotificationRead } from '@/app/api/notifications/mark-read/route';
import {
  archiveNotification,
  markAsRead,
  onNotificationEvent,
} from '@/lib/notification-engine';

function makeRequest(url: string, method: string, body?: Record<string, unknown>) {
  return new NextRequest(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

function idParams(id = 'notification-a') {
  return { params: Promise.resolve({ id }) };
}

describe('notification single-item writes — owner isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { id: 'user-b' };
    state.requireAuth.mockResolvedValue({ id: 'user-b' });
    state.notificationFindFirst.mockResolvedValue({
      id: 'notification-a',
      userId: 'user-b',
      type: 'lead_discovered',
      read: false,
      metadata: '{"source":"test"}',
    });
    state.notificationUpdate.mockResolvedValue({ id: 'notification-a' });
    state.notificationUpdateMany.mockResolvedValue({ count: 1 });
    state.notificationDelete.mockResolvedValue({ id: 'notification-a' });
    state.notificationDeleteMany.mockResolvedValue({ count: 1 });
    state.notificationCount.mockResolvedValue(2);
    state.auditLogCreate.mockResolvedValue({ id: 'audit-a' });
  });

  it('PATCH /api/notifications/[id] writes only within the authenticated owner scope', async () => {
    const response = await patchNotification(
      makeRequest('http://localhost/api/notifications/notification-a', 'PATCH'),
      idParams()
    );

    expect(response.status).toBe(200);
    expect(state.notificationUpdateMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
      data: { read: true },
    });
    expect(state.notificationUpdate).not.toHaveBeenCalled();
  });

  it('DELETE /api/notifications/[id] deletes only within the authenticated owner scope', async () => {
    const response = await deleteNotification(
      makeRequest('http://localhost/api/notifications/notification-a', 'DELETE'),
      idParams()
    );

    expect(response.status).toBe(200);
    expect(state.notificationDeleteMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
    });
    expect(state.notificationDelete).not.toHaveBeenCalled();
  });

  it('PATCH /api/notifications/[id]/read uses the same owner-scoped update', async () => {
    const response = await patchNotificationReadAlias(
      makeRequest('http://localhost/api/notifications/notification-a/read', 'PATCH'),
      idParams()
    );

    expect(response.status).toBe(200);
    expect(state.notificationUpdateMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
      data: { read: true },
    });
  });

  it('POST /api/notifications/mark-read retains the owner predicate for one notification', async () => {
    const response = await markNotificationRead(
      makeRequest('http://localhost/api/notifications/mark-read', 'POST', {
        notificationId: 'notification-a',
      })
    );

    expect(response.status).toBe(200);
    expect(state.notificationUpdateMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
      data: { read: true },
    });
    expect(state.notificationFindFirst).not.toHaveBeenCalled();
  });

  it('returns not found if notification ownership changes before PATCH mutation', async () => {
    state.notificationUpdateMany.mockResolvedValue({ count: 0 });

    const response = await patchNotification(
      makeRequest('http://localhost/api/notifications/notification-a', 'PATCH'),
      idParams()
    );

    expect(response.status).toBe(404);
    expect(state.notificationCount).not.toHaveBeenCalled();
    expect(state.notificationUpdateMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
      data: { read: true },
    });
  });

  it('returns not found if notification ownership changes before DELETE mutation', async () => {
    state.notificationDeleteMany.mockResolvedValue({ count: 0 });

    const response = await deleteNotification(
      makeRequest('http://localhost/api/notifications/notification-a', 'DELETE'),
      idParams()
    );

    expect(response.status).toBe(404);
    expect(state.notificationCount).not.toHaveBeenCalled();
    expect(state.notificationDeleteMany).toHaveBeenCalledWith({
      where: { id: 'notification-a', userId: 'user-b' },
    });
  });

  it('the notification engine stops before event/audit side effects if ownership changes before mark-as-read', async () => {
    const events: Array<{ event: string; userId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = onNotificationEvent((event) => events.push(event));
    state.notificationUpdateMany.mockResolvedValue({ count: 0 });

    try {
      const result = await markAsRead('notification-a', 'user-b');

      expect(result).toBe(false);
      expect(state.notificationUpdateMany).toHaveBeenCalledWith({
        where: { id: 'notification-a', userId: 'user-b' },
        data: { read: true },
      });
      expect(events).toHaveLength(0);
      expect(state.auditLogCreate).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('the notification engine stops before event/audit side effects if ownership changes before archive', async () => {
    const events: Array<{ event: string; userId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = onNotificationEvent((event) => events.push(event));
    state.notificationUpdateMany.mockResolvedValue({ count: 0 });

    try {
      const result = await archiveNotification('notification-a', 'user-b');

      expect(result).toBe(false);
      expect(state.notificationUpdateMany).toHaveBeenCalledWith({
        where: { id: 'notification-a', userId: 'user-b' },
        data: { metadata: expect.stringContaining('"archived":true') },
      });
      expect(events).toHaveLength(0);
      expect(state.auditLogCreate).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('keeps archive and mark-as-read success idempotent for the notification owner', async () => {
    const events: Array<{ event: string; userId: string; data: Record<string, unknown> }> = [];
    const unsubscribe = onNotificationEvent((event) => events.push(event));

    try {
      const readResult = await markAsRead('notification-a', 'user-b');
      const archiveResult = await archiveNotification('notification-a', 'user-b');

      expect(readResult).toBe(true);
      expect(archiveResult).toBe(true);
      expect(state.notificationUpdateMany).toHaveBeenNthCalledWith(1, {
        where: { id: 'notification-a', userId: 'user-b' },
        data: { read: true },
      });
      expect(state.notificationUpdateMany).toHaveBeenNthCalledWith(2, {
        where: { id: 'notification-a', userId: 'user-b' },
        data: { metadata: expect.stringContaining('"archived":true') },
      });
      expect(events.map((event) => event.event)).toEqual([
        'notification_read',
        'notification_archived',
      ]);
      expect(state.auditLogCreate).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });
});
