// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Outbound Webhook Service (NEW-07)
// Covers: https enforcement, event validation, encrypted-at-rest
// secrets with one-time plaintext, rotation, idempotent publishing with
// per-endpoint monotonic sequence, delivery processing with an INJECTED
// fetch (never a real network call), the 30s→…→1h backoff schedule,
// dead-lettering, auto-pause, replay, and the constant-time signature.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';

vi.mock('@/lib/db', () => ({
  db: {
    webhookEndpoint: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    webhookDelivery: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

import {
  registerWebhookEndpoint,
  rotateWebhookSecret,
  listWebhookEndpoints,
  updateWebhookEndpoint,
  deleteWebhookEndpoint,
  pauseWebhookEndpoint,
  resumeWebhookEndpoint,
  publishEvent,
  processDueDeliveries,
  replayDelivery,
  replayAllDead,
  verifyWebhookSignature,
  computeWebhookSignature,
  computeBackoffSeconds,
  getWebhookDeliveryLog,
  WEBHOOK_EVENT_TYPES,
  WebhookServiceError,
  type FetchImpl,
} from '@/lib/webhooks/outbound-webhook-service';
import { db } from '@/lib/db';
import { decryptCredential, encryptCredential } from '@/lib/crypto/encryption';

const mockDb = db as any;

// ===== HELPERS =====

const endpointRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'ep-1',
  userId: 'user-1',
  orgId: null,
  url: 'https://example.com/hook',
  description: null,
  events: JSON.stringify(['lead.created', 'lead.stage_changed']),
  status: 'active',
  pausedReason: null,
  consecutiveFailures: 0,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastRotatedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  secretEncrypted: 'unused',
  ...overrides,
});

const deliveryRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'del-1',
  endpointId: 'ep-1',
  eventId: 'lead.created:lead-1',
  eventType: 'lead.created',
  payload: JSON.stringify({ id: 'lead-1', businessName: 'Cafe One' }),
  sequence: 1,
  status: 'pending',
  attempts: 0,
  nextAttemptAt: new Date('2026-01-01T00:00:00Z'),
  lastAttemptAt: null,
  lastStatusCode: null,
  lastError: null,
  responseSnippet: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  deliveredAt: null,
  ...overrides,
});

const FIXED_NOW = new Date('2026-05-01T12:00:00Z');

/** Build a fetch fake that records calls and returns the given status. */
function makeFetch(status: number, bodyText = 'ok') {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => bodyText } as unknown as Response;
  };
  return { impl, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: no endpoints, no deliveries.
  mockDb.webhookEndpoint.findMany.mockResolvedValue([]);
  mockDb.webhookDelivery.findMany.mockResolvedValue([]);
});

// ===== REGISTRATION =====

describe('registerWebhookEndpoint', () => {
  it('rejects http:// URLs with a clear https-only error', async () => {
    await expect(
      registerWebhookEndpoint({ userId: 'user-1', url: 'http://example.com/hook', events: ['lead.created'] })
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
    expect(mockDb.webhookEndpoint.create).not.toHaveBeenCalled();
  });

  it('rejects malformed URLs', async () => {
    await expect(
      registerWebhookEndpoint({ userId: 'user-1', url: 'not-a-url', events: ['lead.created'] })
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('rejects an empty or unknown event list', async () => {
    await expect(
      registerWebhookEndpoint({ userId: 'user-1', url: 'https://example.com/hook', events: [] })
    ).rejects.toMatchObject({ code: 'INVALID_EVENTS' });
    await expect(
      registerWebhookEndpoint({ userId: 'user-1', url: 'https://example.com/hook', events: ['nope.nope'] })
    ).rejects.toMatchObject({ code: 'INVALID_EVENTS' });
  });

  it('stores the secret encrypted at rest and returns the plaintext exactly once', async () => {
    mockDb.webhookEndpoint.create.mockImplementation(async ({ data }: any) => ({
      ...endpointRow(),
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    const result = await registerWebhookEndpoint({
      userId: 'user-1',
      url: 'https://example.com/hook',
      events: ['lead.created'],
      description: 'CRM sync',
    });

    // Stored ciphertext is NOT the plaintext and is the v1: GCM format.
    const stored = mockDb.webhookEndpoint.create.mock.calls[0][0].data;
    expect(stored.secretEncrypted).toMatch(/^v1:/);
    expect(stored.secretEncrypted).not.toBe(result.secret);
    // Round-trips to the same secret via decryptCredential.
    expect(decryptCredential(stored.secretEncrypted)).toBe(result.secret);
    expect(result.secret).toMatch(/^[0-9a-f]{64}$/);
    // The serialized endpoint view never contains the secret or ciphertext.
    expect(JSON.stringify(result.endpoint)).not.toContain(result.secret);
    expect(JSON.stringify(result.endpoint)).not.toContain('secretEncrypted');
    expect(result.endpoint.events).toEqual(['lead.created']);
    expect(stored.events).toBe(JSON.stringify(['lead.created']));
  });

  it('listWebhookEndpoints never selects secret material', async () => {
    mockDb.webhookEndpoint.findMany.mockResolvedValue([endpointRow()]);
    const endpoints = await listWebhookEndpoints('user-1');
    const select = mockDb.webhookEndpoint.findMany.mock.calls[0][0].select;
    expect(select.secretEncrypted).toBeUndefined();
    expect(JSON.stringify(endpoints)).not.toContain('secretEncrypted');
    expect(endpoints[0].id).toBe('ep-1');
  });
});

describe('rotateWebhookSecret', () => {
  it('returns a new plaintext secret exactly once and stamps lastRotatedAt', async () => {
    const secretEncrypted = 'v1:old';
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow({ secretEncrypted }));
    mockDb.webhookEndpoint.update.mockImplementation(async ({ data }: any) => ({
      ...endpointRow(),
      ...data,
      lastRotatedAt: new Date(FIXED_NOW),
    }));

    const result = await rotateWebhookSecret('ep-1', 'user-1');
    const updateData = mockDb.webhookEndpoint.update.mock.calls[0][0].data;
    expect(updateData.secretEncrypted).toMatch(/^v1:/);
    expect(updateData.secretEncrypted).not.toBe('v1:old');
    expect(decryptCredential(updateData.secretEncrypted)).toBe(result.secret);
    expect(result.lastRotatedAt).toBeTypeOf('string');
  });

  it('404s when the endpoint is not owned by the user', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(null);
    await expect(rotateWebhookSecret('ep-x', 'user-2')).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });
});

describe('endpoint management', () => {
  it('update enforces https and event validation', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());
    await expect(
      updateWebhookEndpoint({ endpointId: 'ep-1', userId: 'user-1', url: 'http://insecure' })
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
    await expect(
      updateWebhookEndpoint({ endpointId: 'ep-1', userId: 'user-1', events: ['bogus'] })
    ).rejects.toMatchObject({ code: 'INVALID_EVENTS' });
  });

  it('pause/resume transitions and delete removes deliveries with the endpoint', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow({ status: 'paused', pausedReason: 'test' }));

    await pauseWebhookEndpoint('ep-1', 'user-1', 'manual test');
    expect(mockDb.webhookEndpoint.update.mock.calls[0][0].data.status).toBe('paused');

    await resumeWebhookEndpoint('ep-1', 'user-1');
    expect(mockDb.webhookEndpoint.update.mock.calls[1][0].data).toMatchObject({
      status: 'active',
      pausedReason: null,
      consecutiveFailures: 0,
    });

    await deleteWebhookEndpoint('ep-1', 'user-1');
    expect(mockDb.webhookDelivery.deleteMany).toHaveBeenCalledWith({ where: { endpointId: 'ep-1' } });
    expect(mockDb.webhookEndpoint.delete).toHaveBeenCalledWith({ where: { id: 'ep-1' } });
  });
});

// ===== PUBLISHING =====

describe('publishEvent', () => {
  it('creates a delivery per ACTIVE subscribed endpoint with idempotent eventId', async () => {
    // The DB mock honors the service's where clause (status active +
    // JSON-quoted event subscription), like the real Prisma query.
    mockDb.webhookEndpoint.findMany.mockImplementation(async ({ where }: any) =>
      [
        endpointRow({ id: 'ep-1', events: JSON.stringify(['lead.created']) }),
        endpointRow({ id: 'ep-2', events: JSON.stringify(['deal.won']) }), // not subscribed
        endpointRow({ id: 'ep-3', events: JSON.stringify(['lead.created']), status: 'paused' }), // paused
      ].filter(
        (ep) =>
          ep.status === where.status &&
          (where.events?.contains ? ep.events.includes(where.events.contains) : true)
      )
    );
    mockDb.webhookDelivery.findFirst.mockResolvedValue(null); // first delivery ever
    mockDb.webhookDelivery.create.mockResolvedValue(deliveryRow());

    await publishEvent({
      userId: 'user-1',
      eventType: 'lead.created',
      payload: { id: 'lead-9', businessName: 'Cafe Nine' },
    });

    expect(mockDb.webhookDelivery.create).toHaveBeenCalledTimes(1);
    const data = mockDb.webhookDelivery.create.mock.calls[0][0].data;
    expect(data.endpointId).toBe('ep-1');
    expect(data.eventId).toBe('lead.created:lead-9');
    expect(data.sequence).toBe(1);
    expect(data.status).toBe('pending');
    expect(JSON.parse(data.payload)).toEqual({ id: 'lead-9', businessName: 'Cafe Nine' });
  });

  it('skips duplicate (endpointId, eventId) inserts instead of throwing (at-least-once)', async () => {
    mockDb.webhookEndpoint.findMany.mockResolvedValue([
      endpointRow({ id: 'ep-1', events: JSON.stringify(['lead.created']) }),
    ]);
    mockDb.webhookDelivery.findFirst.mockResolvedValue({ sequence: 3 });
    mockDb.webhookDelivery.create.mockRejectedValue(new Error('Unique constraint failed: (endpointId, eventId)'));

    await expect(
      publishEvent({ userId: 'user-1', eventType: 'lead.created', payload: { id: 'lead-1' } })
    ).resolves.toBeUndefined();
  });

  it('uses per-endpoint monotonic sequence (max+1)', async () => {
    mockDb.webhookEndpoint.findMany.mockResolvedValue([
      endpointRow({ id: 'ep-1', events: JSON.stringify(['lead.created']) }),
    ]);
    mockDb.webhookDelivery.findFirst.mockResolvedValue({ sequence: 41 });
    mockDb.webhookDelivery.create.mockResolvedValue(deliveryRow());

    await publishEvent({ userId: 'user-1', eventType: 'lead.created', payload: { id: 'lead-1' } });
    expect(mockDb.webhookDelivery.create.mock.calls[0][0].data.sequence).toBe(42);
    expect(mockDb.webhookDelivery.findFirst.mock.calls[0][0].orderBy).toEqual({ sequence: 'desc' });
  });

  it('never throws — even when the endpoint query fails entirely', async () => {
    mockDb.webhookEndpoint.findMany.mockRejectedValue(new Error('db exploded'));
    await expect(
      publishEvent({ userId: 'user-1', eventType: 'lead.created', payload: { id: 'x' } })
    ).resolves.toBeUndefined();
  });

  it('ignores unknown event types without touching the DB', async () => {
    await expect(
      publishEvent({ userId: 'user-1', eventType: 'bogus' as any, payload: { id: 'x' } })
    ).resolves.toBeUndefined();
    expect(mockDb.webhookEndpoint.findMany).not.toHaveBeenCalled();
    expect(mockDb.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it('documents the full event catalog', () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual(['lead.created', 'lead.stage_changed', 'deal.won', 'deal.lost']);
  });
});

// ===== DELIVERY PROCESSING =====

describe('processDueDeliveries', () => {
  const activeEndpoint = (overrides: Record<string, unknown> = {}) => ({
    id: 'ep-1',
    status: 'active',
    secretEncrypted: undefined, // replaced per test
    url: 'https://example.com/hook',
    consecutiveFailures: 0,
    ...overrides,
  });

  function setup(secret: string, delivery: Record<string, unknown> = {}, endpoint: Record<string, unknown> = {}) {
    const secretEncrypted = encryptForTest(secret);
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(activeEndpoint({ secretEncrypted, ...endpoint }));
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow(delivery)]);
    return secretEncrypted;
  }

  function encryptForTest(plaintext: string): string {
    // Real AES-256-GCM via the production encryption module.
    return encryptCredential(plaintext);
  }

  it('requires an injected fetchImpl — never a default network call', async () => {
    await expect(processDueDeliveries({} as any)).rejects.toMatchObject({
      code: 'FETCH_IMPL_REQUIRED',
    });
    expect(mockDb.webhookDelivery.findMany).not.toHaveBeenCalled();
  });

  it('delivers 2xx: marks delivered, resets the endpoint failure counter', async () => {
    const secret = 'a'.repeat(64);
    setup(secret);
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(200);

    const result = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });

    expect(result).toEqual({ processed: 1, delivered: 1, failed: 0, dead: 0, skipped: 0 });
    const deliveryUpdate = mockDb.webhookDelivery.update.mock.calls[0][0].data;
    expect(deliveryUpdate.status).toBe('delivered');
    expect(deliveryUpdate.deliveredAt).toEqual(FIXED_NOW);
    expect(deliveryUpdate.lastError).toBeNull();

    const endpointUpdate = mockDb.webhookEndpoint.update.mock.calls[0][0].data;
    expect(endpointUpdate).toMatchObject({ lastSuccessAt: FIXED_NOW, consecutiveFailures: 0 });
  });

  it('signs every delivery: X-AQOS-Signature = HMAC over eventId.timestamp.payload', async () => {
    const secret = 'b'.repeat(64);
    setup(secret);
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(200);

    await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });

    expect(fetch.calls).toHaveLength(1);
    const headers = fetch.calls[0].init.headers as Record<string, string>;
    const timestamp = Math.floor(FIXED_NOW.getTime() / 1000);

    expect(headers['X-AQOS-Event']).toBe('lead.created:lead-1');
    expect(headers['X-AQOS-Delivery-Id']).toBe('del-1');
    expect(headers['X-AQOS-Timestamp']).toBe(String(timestamp));

    const delivery = deliveryRow();
    const expected = computeWebhookSignature(secret, delivery.eventId, timestamp, delivery.payload);
    expect(headers['X-AQOS-Signature']).toBe(expected);
    // And the exported verifier accepts the exact header values.
    expect(
      verifyWebhookSignature(secret, delivery.eventId, timestamp, delivery.payload, headers['X-AQOS-Signature'])
    ).toBe(true);
  });

  it('non-2xx: increments attempts, sets bounded error/snippet and 30s first backoff', async () => {
    const secret = 'c'.repeat(64);
    setup(secret, { attempts: 0 });
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(500, 'x'.repeat(1000));

    const result = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });
    expect(result.failed).toBe(1);

    const data = mockDb.webhookDelivery.update.mock.calls[0][0].data;
    expect(data.status).toBe('failed');
    expect(data.attempts).toBe(1);
    expect(data.lastStatusCode).toBe(500);
    expect(data.lastError).toBe('HTTP 500');
    // Response snippet bounded to 200 chars.
    expect(data.responseSnippet).toBe('x'.repeat(200));
    // First backoff: 30s.
    expect(data.nextAttemptAt).toEqual(new Date(FIXED_NOW.getTime() + 30_000));
  });

  it('follows the exponential backoff schedule and dies after 6 attempts', async () => {
    const secret = 'd'.repeat(64);
    setup(secret, { attempts: 0 });
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(503);

    // attempts 1..5 → failed with 30, 60, 120, 240, 480s backoff.
    const expectedBackoffs = [30, 60, 120, 240, 480];
    for (let i = 0; i < expectedBackoffs.length; i++) {
      const currentAttempts = i; // 0-based: attempts BEFORE this try
      mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow({ attempts: currentAttempts })]);
      const result = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });
      expect(result.failed).toBe(1);
      const data = mockDb.webhookDelivery.update.mock.calls.at(-1)![0].data;
      expect(data.attempts).toBe(currentAttempts + 1);
      expect(data.status).toBe('failed');
      expect(data.nextAttemptAt).toEqual(new Date(FIXED_NOW.getTime() + expectedBackoffs[i] * 1000));
    }

    // 6th attempt → dead.
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow({ attempts: 5 })]);
    const deadResult = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });
    expect(deadResult.dead).toBe(1);
    const data = mockDb.webhookDelivery.update.mock.calls.at(-1)![0].data;
    expect(data.status).toBe('dead');
    expect(data.attempts).toBe(6);
  });

  it('network errors are treated as failures (not crashes)', async () => {
    const secret = 'e'.repeat(64);
    setup(secret);
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const failing: FetchImpl = async () => {
      throw new Error('ECONNREFUSED');
    };

    const result = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: failing });
    expect(result.failed).toBe(1);
    const data = mockDb.webhookDelivery.update.mock.calls[0][0].data;
    expect(data.lastError).toBe('ECONNREFUSED');
    expect(data.lastStatusCode).toBeNull();
  });

  it('auto-pauses the endpoint after 10 consecutive failures', async () => {
    const secret = 'f'.repeat(64);
    setup(secret, {}, { consecutiveFailures: 9 });
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(500);

    await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });

    const endpointUpdate = mockDb.webhookEndpoint.update.mock.calls[0][0].data;
    expect(endpointUpdate.consecutiveFailures).toBe(10);
    expect(endpointUpdate.status).toBe('paused');
    expect(endpointUpdate.pausedReason).toContain('Auto-paused');
  });

  it('below the auto-pause threshold the endpoint stays active', async () => {
    const secret = '1'.repeat(64);
    setup(secret, {}, { consecutiveFailures: 4 });
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());
    mockDb.webhookEndpoint.update.mockResolvedValue(endpointRow());
    const fetch = makeFetch(500);

    await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });
    const endpointUpdate = mockDb.webhookEndpoint.update.mock.calls[0][0].data;
    expect(endpointUpdate.consecutiveFailures).toBe(5);
    expect(endpointUpdate.status).toBeUndefined();
  });

  it('skips deliveries for paused or deleted endpoints (left pending for recovery)', async () => {
    const secret = '2'.repeat(64);
    const secretEncrypted = encryptForTest(secret);
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(activeEndpoint({ secretEncrypted, status: 'paused' }));
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow()]);
    const fetch = makeFetch(200);

    const result = await processDueDeliveries({ now: FIXED_NOW, fetchImpl: fetch.impl });
    expect(result.skipped).toBe(1);
    expect(fetch.calls).toHaveLength(0);
    expect(mockDb.webhookDelivery.update).not.toHaveBeenCalled();
  });

  it('bounds the batch size (max 50)', async () => {
    mockDb.webhookDelivery.findMany.mockResolvedValue([]);
    await processDueDeliveries({ now: FIXED_NOW, fetchImpl: makeFetch(200).impl, limit: 999 });
    expect(mockDb.webhookDelivery.findMany.mock.calls[0][0].take).toBe(50);
  });

  it('caps the backoff schedule at 1 hour', () => {
    expect(computeBackoffSeconds(1)).toBe(30);
    expect(computeBackoffSeconds(2)).toBe(60);
    expect(computeBackoffSeconds(3)).toBe(120);
    expect(computeBackoffSeconds(7)).toBe(1920);
    expect(computeBackoffSeconds(8)).toBe(3600); // 30*2^7 = 3840 → capped
    expect(computeBackoffSeconds(50)).toBe(3600);
  });
});

// ===== REPLAY =====

describe('replay / recovery', () => {
  it('replayDelivery resets a delivery to pending with attempts 0 (owner only)', async () => {
    mockDb.webhookDelivery.findFirst.mockResolvedValue(deliveryRow({ status: 'dead', attempts: 6 }));
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());
    mockDb.webhookDelivery.update.mockResolvedValue(deliveryRow());

    await replayDelivery('del-1', 'user-1');
    const data = mockDb.webhookDelivery.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'pending', attempts: 0, deliveredAt: null });

    // Foreign user → 404.
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(null);
    await expect(replayDelivery('del-1', 'user-2')).rejects.toMatchObject({ status: 404 });
  });

  it('replayAllDead resets every dead delivery of an owned endpoint', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());
    mockDb.webhookDelivery.updateMany.mockResolvedValue({ count: 7 });

    const count = await replayAllDead('ep-1', 'user-1');
    expect(count).toBe(7);
    expect(mockDb.webhookDelivery.updateMany).toHaveBeenCalledWith({
      where: { endpointId: 'ep-1', status: 'dead' },
      data: expect.objectContaining({ status: 'pending', attempts: 0 }),
    });
  });
});

// ===== SIGNATURE VERIFICATION =====

describe('verifyWebhookSignature (constant-time)', () => {
  const secret = 's'.repeat(64);
  const eventId = 'lead.created:lead-1';
  const timestamp = 1760000000;
  const payload = JSON.stringify({ id: 'lead-1' });

  it('accepts a correctly recomputed signature', () => {
    const signature = computeWebhookSignature(secret, eventId, timestamp, payload);
    expect(verifyWebhookSignature(secret, eventId, timestamp, payload, signature)).toBe(true);
  });

  it('rejects tampered payloads, wrong timestamps and wrong secrets', () => {
    const signature = computeWebhookSignature(secret, eventId, timestamp, payload);
    expect(verifyWebhookSignature(secret, eventId, timestamp, JSON.stringify({ id: 'tampered' }), signature)).toBe(false);
    expect(verifyWebhookSignature(secret, eventId, timestamp + 1, payload, signature)).toBe(false);
    expect(verifyWebhookSignature('t'.repeat(64), eventId, timestamp, payload, signature)).toBe(false);
  });

  it('rejects malformed signatures without throwing (length-safe)', () => {
    expect(verifyWebhookSignature(secret, eventId, timestamp, payload, '')).toBe(false);
    expect(verifyWebhookSignature(secret, eventId, timestamp, payload, 'zz')).toBe(false);
    expect(verifyWebhookSignature(secret, eventId, timestamp, payload, 'nothex')).toBe(false);
  });
});

// ===== DELIVERY LOG =====

describe('getWebhookDeliveryLog', () => {
  it('enforces ownership and paginates', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow({ status: 'delivered', attempts: 1 })]);
    mockDb.webhookDelivery.count.mockResolvedValue(1);

    const log = await getWebhookDeliveryLog('ep-1', 'user-1', { limit: 5, offset: 0 });
    expect(mockDb.webhookEndpoint.findFirst.mock.calls[0][0].where).toEqual({ id: 'ep-1', userId: 'user-1' });
    expect(log.total).toBe(1);
    expect(log.deliveries[0]).toMatchObject({ id: 'del-1', status: 'delivered', attempts: 1 });
    expect(log.deliveries[0].createdAt).toBeTypeOf('string');
  });

  it('404s for foreign endpoints', async () => {
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(null);
    await expect(getWebhookDeliveryLog('ep-1', 'user-2')).rejects.toBeInstanceOf(WebhookServiceError);
  });
});
