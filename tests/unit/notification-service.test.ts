// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Notification Service contract
// Covers: type validation alignment (workflow_completed etc.),
// persistence success/failure, deduplicated creation (at-most-once
// per dedupe key), dedupe-window propagation and fail-closed dedupe
// lookup behaviour.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    notification: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

vi.mock('@/lib/realtime-event-bus', () => ({
  // publishNotificationCreated() calls .catch() on the result — the double
  // must return a promise, exactly like the real event bus.
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

import {
  createNotification,
  createNotificationOnce,
} from '@/lib/notification-service';
import { db } from '@/lib/db';
import { publishEvent } from '@/lib/realtime-event-bus';

const mockDb = db as any;
const mockPublish = publishEvent as ReturnType<typeof vi.fn>;

const PERSISTED_ROW = {
  id: 'notif_1',
  userId: 'user_1',
  type: 'workflow_completed',
  title: 'Workflow completed',
  message: 'A workflow run finished successfully.',
  read: false,
  actionUrl: '/business-ai/workflows',
  metadata: null,
  deliveredVia: 'in_app',
  createdAt: new Date('2026-12-30T00:00:00Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.notification.create.mockResolvedValue({ ...PERSISTED_ROW });
  mockDb.notification.findFirst.mockResolvedValue(null);
  // Re-pin the realtime double after clearAllMocks: publishEvent must keep
  // returning a resolved promise or publishNotificationCreated() throws.
  (publishEvent as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
});

// ─────────────────────────────────────────────────────────────
// Type-contract alignment
// ─────────────────────────────────────────────────────────────

describe('notification type contract', () => {
  // Every type a production producer actually emits through
  // createNotification/createNotificationOnce/notifyUser must be part
  // of the service's valid set — no "Unknown notification type" warning.
  const ESTABLISHED_PRODUCT_TYPES = [
    // original valid set
    'deal_won', 'lead_reply', 'analysis', 'stage_advanced',
    'payment_success', 'payment_failure', 'refund_processed', 'chargeback_received',
    'subscription_renewed', 'subscription_cancelling', 'subscription_expired',
    'credit_assigned', 'credit_low', 'payment', 'team_invite', 'system',
    // workflow / discovery / campaign (previously missing)
    'workflow_completed', 'workflow_failed',
    'discovery_completed', 'discovery_failed',
    'campaign_completed', 'campaign_failed',
    // platform operations (previously missing)
    'api_key_created', 'api_key_revoked',
    'credit_critical', 'system_failure',
    // AI completion (previously missing; emitted by prospecting/pipeline,
    // autonomous-sdr-pipeline, gap-analysis-service; established in
    // notification-engine.ts and use-live-ai.ts)
    'ai_analysis_complete',
  ];

  it('accepts every established product notification type without warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const type of ESTABLISHED_PRODUCT_TYPES) {
      mockDb.notification.create.mockResolvedValue({ ...PERSISTED_ROW, type });
      await createNotification({
        userId: 'user_1',
        type,
        title: 't',
        message: 'm',
      });
    }

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('still warns for genuinely unknown types (contract is not a wildcard)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await createNotification({
      userId: 'user_1',
      type: 'definitely_not_a_product_type',
      title: 't',
      message: 'm',
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('Unknown notification type');
    warnSpy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────
// createNotification: persistence and failure
// ─────────────────────────────────────────────────────────────

describe('createNotification', () => {
  it('persists the row and returns the persisted projection', async () => {
    const result = await createNotification({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 'Workflow completed',
      message: 'A workflow run finished successfully.',
      actionUrl: '/business-ai/workflows',
      metadata: { workflowId: 'wf_1' },
    });

    expect(mockDb.notification.create).toHaveBeenCalledWith({
      data: {
        userId: 'user_1',
        type: 'workflow_completed',
        title: 'Workflow completed',
        message: 'A workflow run finished successfully.',
        actionUrl: '/business-ai/workflows',
        metadata: JSON.stringify({ workflowId: 'wf_1' }),
        deliveredVia: 'in_app',
      },
    });
    expect(result).toEqual({
      id: PERSISTED_ROW.id,
      type: PERSISTED_ROW.type,
      title: PERSISTED_ROW.title,
      message: PERSISTED_ROW.message,
      read: PERSISTED_ROW.read,
      actionUrl: PERSISTED_ROW.actionUrl,
      createdAt: PERSISTED_ROW.createdAt,
    });
    // Realtime fan-out fires after persistence.
    expect(mockPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'notification_events',
        eventType: 'notification_created',
        userId: 'user_1',
      }),
    );
  });

  it('returns null (never throws) when persistence fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockDb.notification.create.mockRejectedValue(new Error('db write failed'));

    const result = await createNotification({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 't',
      message: 'm',
    });

    expect(result).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      '[notification-service] Failed to create notification:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────
// createNotificationOnce: dedupe and idempotency
// ─────────────────────────────────────────────────────────────

describe('createNotificationOnce', () => {
  it('creates once per dedupe key and returns the duplicate on the second call', async () => {
    // First call: lookup misses → creates with the key embedded in metadata.
    const first = await createNotificationOnce({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 't',
      message: 'm',
      metadata: { executionId: 'exec_1' },
      dedupeKey: 'wfexec:exec_1:completed',
    });
    expect(first).toEqual({ id: 'notif_1', duplicate: false });
    expect(mockDb.notification.create).toHaveBeenCalledTimes(1);
    expect(mockDb.notification.create.mock.calls[0][0].data.metadata).toContain(
      '"dedupeKey":"wfexec:exec_1:completed"',
    );

    // Second call: the real database would now return the persisted row.
    mockDb.notification.findFirst.mockResolvedValue({ id: 'notif_1' });
    const second = await createNotificationOnce({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 't',
      message: 'm',
      dedupeKey: 'wfexec:exec_1:completed',
    });
    expect(second).toEqual({ id: 'notif_1', duplicate: true });
    expect(mockDb.notification.create).toHaveBeenCalledTimes(1);
  });

  it('looks up the dedupe key scoped to the user with an optional time window', async () => {
    const before = Date.now();
    await createNotificationOnce({
      userId: 'user_1',
      type: 'workflow_failed',
      title: 't',
      message: 'm',
      dedupeKey: 'wfexec:exec_1:failed',
      dedupeWindowMinutes: 60,
    });

    expect(mockDb.notification.findFirst).toHaveBeenCalledTimes(1);
    const where = mockDb.notification.findFirst.mock.calls[0][0].where;
    expect(where.userId).toBe('user_1');
    expect(where.metadata).toEqual({ contains: '"dedupeKey":"wfexec:exec_1:failed"' });
    const gte = where.createdAt.gte as Date;
    expect(gte.getTime()).toBeGreaterThanOrEqual(before - 61 * 60 * 1000);
    expect(gte.getTime()).toBeLessThanOrEqual(Date.now() - 59 * 60 * 1000);
  });

  it('creates directly when no dedupe key is provided (no lookup)', async () => {
    const result = await createNotificationOnce({
      userId: 'user_1',
      type: 'system',
      title: 't',
      message: 'm',
    });

    expect(mockDb.notification.findFirst).not.toHaveBeenCalled();
    expect(result).toEqual({ id: 'notif_1', duplicate: false });
    expect(mockDb.notification.create).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the dedupe lookup fails — no create, preserving at-most-once', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockDb.notification.findFirst.mockRejectedValue(new Error('lookup failed'));

    const result = await createNotificationOnce({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 't',
      message: 'm',
      dedupeKey: 'wfexec:exec_1:completed',
    });

    // The idempotency guarantee is "at most once": unable to prove the
    // notification is absent, the service must not risk a duplicate.
    expect(result).toEqual({ id: null, duplicate: false });
    expect(mockDb.notification.create).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      '[notification-service] dedupe lookup failed; skipping create to preserve at-most-once:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it('returns a null id (not a throw) when persistence fails after a lookup miss', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockDb.notification.create.mockRejectedValue(new Error('db write failed'));

    const result = await createNotificationOnce({
      userId: 'user_1',
      type: 'workflow_completed',
      title: 't',
      message: 'm',
      dedupeKey: 'wfexec:exec_1:completed',
    });

    expect(result).toEqual({ id: null, duplicate: false });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
