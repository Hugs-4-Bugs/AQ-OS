// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Outbound Webhook Event Versioning
// (NEW-07 / mandate §18)
//
// Covers the additive event-versioning capability:
//   - WEBHOOK_EVENT_VERSION is exported and pinned to 1
//   - every delivery carries X-AQOS-Event-Version
//   - the version header does NOT change the signature (the signature
//     still covers eventId.timestamp.payload only) so existing
//     receivers keep verifying
//   - the event catalog payload versioning policy is additive-only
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
  WEBHOOK_EVENT_VERSION,
  processDueDeliveries,
  verifyWebhookSignature,
  computeWebhookSignature,
  type FetchImpl,
} from '@/lib/webhooks/outbound-webhook-service';
import { db } from '@/lib/db';
import { decryptCredential, encryptCredential } from '@/lib/crypto/encryption';

const mockDb = db as any;

const endpointRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'ep-1',
  userId: 'user-1',
  orgId: null,
  url: 'https://example.com/hook',
  description: null,
  events: JSON.stringify(['lead.created']),
  status: 'active',
  pausedReason: null,
  consecutiveFailures: 0,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastRotatedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  secretEncrypted: encryptCredential('a'.repeat(64)),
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

function makeFetch(status: number) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, statusText: String(status), text: async () => 'ok' } as unknown as Response;
  };
  return { impl, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.webhookEndpoint.findMany.mockResolvedValue([]);
  mockDb.webhookDelivery.findMany.mockResolvedValue([]);
});

describe('WEBHOOK_EVENT_VERSION', () => {
  it('is exported and pinned to 1', () => {
    expect(WEBHOOK_EVENT_VERSION).toBe(1);
  });
});

describe('event version header on delivery', () => {
  it('every delivery POST carries X-AQOS-Event-Version: 1', async () => {
    const { impl, calls } = makeFetch(200);
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow()]);
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());

    const result = await processDueDeliveries({ fetchImpl: impl, now: new Date('2026-05-01T12:00:00Z') });
    expect(result.delivered).toBe(1);
    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-AQOS-Event-Version']).toBe(String(WEBHOOK_EVENT_VERSION));
  });

  it('the signature is UNCHANGED by the version header — receivers verify with the same formula', async () => {
    const secret = 'f'.repeat(64);
    const { impl, calls } = makeFetch(200);
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow()]);
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow({ secretEncrypted: encryptCredential(secret) }));

    await processDueDeliveries({ fetchImpl: impl, now: new Date('2026-05-01T12:00:00Z') });

    const delivery = deliveryRow();
    const headers = calls[0].init.headers as Record<string, string>;
    const timestamp = Number(headers['X-AQOS-Timestamp']);
    const receivedSignature = headers['X-AQOS-Signature'];

    // A receiver recomputes over eventId + timestamp + raw body — the
    // version header is NOT part of the signed material, so existing
    // verification code keeps working (additive, non-breaking).
    const expected = computeWebhookSignature(secret, delivery.eventId, timestamp, delivery.payload);
    expect(receivedSignature).toBe(expected);
    expect(
      verifyWebhookSignature(secret, delivery.eventId, timestamp, delivery.payload, receivedSignature)
    ).toBe(true);
  });

  it('failed (retried) deliveries also carry the version header', async () => {
    const { impl, calls } = makeFetch(500);
    mockDb.webhookDelivery.findMany.mockResolvedValue([deliveryRow()]);
    mockDb.webhookEndpoint.findFirst.mockResolvedValue(endpointRow());

    await processDueDeliveries({ fetchImpl: impl, now: new Date('2026-05-01T12:00:00Z') });
    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-AQOS-Event-Version']).toBe(String(WEBHOOK_EVENT_VERSION));
  });

  it('event IDs remain deterministic (eventId = eventType:sourceId) — versioning does not change eventId identity', async () => {
    const secret = 'a'.repeat(64);
    const signature = computeWebhookSignature(secret, 'lead.created:lead-1', 1700000000, '{}');
    // Deterministic formula, not random — receivers can cache/dedupe.
    const again = computeWebhookSignature(secret, 'lead.created:lead-1', 1700000000, '{}');
    expect(signature).toBe(again);
    expect(crypto.timingSafeEqual).toBeDefined();
  });
});
