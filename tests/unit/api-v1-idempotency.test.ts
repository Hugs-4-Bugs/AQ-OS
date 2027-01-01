// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Public API v1 Idempotency + Versioning
// (NEW-07 / mandate §18)
//
// Covers the additive middleware capabilities:
//   - X-API-Version stamped on every success AND error response
//   - Idempotency-Key validation (400 on malformed keys)
//   - POST replay: same key + same body → cached response with
//     X-Idempotent-Replay, handler NOT re-executed
//   - POST key reuse with a different body/path → 400 IDEMPOTENCY_KEY_REUSED
//   - 5xx responses are NOT cached (a client may retry the same key)
//   - GET requests with an Idempotency-Key are ignored (no caching)
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

vi.mock('@/lib/api-key-service', () => ({
  verifyApiKey: vi.fn(),
  recordApiKeyUsage: vi.fn().mockResolvedValue(undefined),
  isValidKeyFormat: vi.fn(
    (key: string) =>
      (key.startsWith('aq_live_') || key.startsWith('aq_test_')) && key.length > 20
  ),
}));

import {
  withApiKey,
  API_VERSION,
  __resetV1RateLimiterForTests,
  __resetV1IdempotencyForTests,
} from '@/lib/api-v1/middleware';
import { verifyApiKey, recordApiKeyUsage } from '@/lib/api-key-service';

const mockVerify = verifyApiKey as ReturnType<typeof vi.fn>;
const mockRecordUsage = recordApiKeyUsage as ReturnType<typeof vi.fn>;

const VALID_KEY = 'aq_live_0123456789abcdef0123456789abcdef';
const IDEMPOTENCY_KEY = 'order-ref-000123';

function makeRequest(options: {
  authorization?: string;
  method?: string;
  idempotencyKey?: string;
  body?: string;
  url?: string;
} = {}): NextRequest {
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;
  return new NextRequest(options.url ?? 'http://localhost/api/v1/leads', {
    method: options.method ?? 'GET',
    headers,
    body: options.body,
  });
}

function validVerification(overrides: Record<string, unknown> = {}) {
  return {
    valid: true,
    apiKey: {
      id: 'key-1',
      userId: 'user-1',
      orgId: null,
      environment: 'live',
      scopes: ['leads.read', 'leads.write'],
      status: 'active',
      rateLimitPerHour: 1000,
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetV1RateLimiterForTests();
  __resetV1IdempotencyForTests();
  mockRecordUsage.mockResolvedValue(undefined);
});

describe('X-API-Version response stamping', () => {
  it('stamps X-API-Version on successful handler responses', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ data: [] })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-API-Version')).toBe(String(API_VERSION));
  });

  it('stamps X-API-Version on error responses (401)', async () => {
    const res = await withApiKey(
      makeRequest(),
      async () => NextResponse.json({ ok: true })
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('X-API-Version')).toBe(String(API_VERSION));
  });

  it('exposes API_VERSION as 1 (matching the /api/v1 URI path)', () => {
    expect(API_VERSION).toBe(1);
  });
});

describe('Idempotency-Key validation', () => {
  it('400 IDEMPOTENCY_KEY_INVALID for a too-short key', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}`, method: 'POST', idempotencyKey: 'short', body: '{}' }),
      async () => NextResponse.json({ data: {} }, { status: 201 })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('400 IDEMPOTENCY_KEY_INVALID for a key containing whitespace', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const res = await withApiKey(
      makeRequest({
        authorization: `Bearer ${VALID_KEY}`,
        method: 'POST',
        idempotencyKey: 'has spaces inside',
        body: '{}',
      }),
      async () => NextResponse.json({ data: {} }, { status: 201 })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('does NOT reject a GET request that carries a (valid) Idempotency-Key', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handler = vi.fn(async () => NextResponse.json({ data: [] }));
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}`, idempotencyKey: IDEMPOTENCY_KEY }),
      handler
    );
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(res.headers.get('X-Idempotent-Replay')).toBeNull();
  });
});

describe('POST idempotent replay', () => {
  function postWithKey(key: string, body: string, handlerCallCount: { n: number }) {
    return withApiKey(
      makeRequest({
        authorization: `Bearer ${VALID_KEY}`,
        method: 'POST',
        idempotencyKey: key,
        body,
      }),
      async () => {
        handlerCallCount.n += 1;
        return NextResponse.json({ data: { leadId: `lead-${handlerCallCount.n}` } }, { status: 201 });
      }
    );
  }

  it('replays the cached response WITHOUT re-executing the handler', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    const first = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(first.status).toBe(201);
    expect(handlerCallCount.n).toBe(1);
    expect(first.headers.get('X-Idempotent-Replay')).toBeNull();
    const firstBody = await first.json();

    const second = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(second.status).toBe(201);
    expect(handlerCallCount.n).toBe(1); // handler NOT re-executed
    expect(second.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(second.headers.get('X-API-Version')).toBe(String(API_VERSION));
    const secondBody = await second.json();
    expect(secondBody).toEqual(firstBody); // same lead id — no duplicate create
  });

  it('400 IDEMPOTENCY_KEY_REUSED when the same key is sent with a different body', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    const second = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Other"}', handlerCallCount);
    expect(second.status).toBe(400);
    const body = await second.json();
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(handlerCallCount.n).toBe(1);
  });

  it('keys the cache per API key — another key with the same idempotency key executes normally', async () => {
    mockVerify.mockResolvedValueOnce(validVerification());
    mockVerify.mockResolvedValueOnce(
      validVerification({ id: 'key-2', userId: 'user-2' })
    );
    const handlerCallCount = { n: 0 };

    await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    const second = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Other"}', handlerCallCount);
    // Different API key → different cache namespace → no replay, no error.
    expect(second.status).toBe(201);
    expect(handlerCallCount.n).toBe(2);
    expect(second.headers.get('X-Idempotent-Replay')).toBeNull();
  });

  it('does NOT cache 5xx responses — the same key can be retried after a server error', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    const failing = await withApiKey(
      makeRequest({
        authorization: `Bearer ${VALID_KEY}`,
        method: 'POST',
        idempotencyKey: IDEMPOTENCY_KEY,
        body: '{"businessName":"Acme"}',
      }),
      async () => {
        handlerCallCount.n += 1;
        return NextResponse.json({ error: { code: 'INTERNAL_ERROR', message: 'x', requestId: 'r' } }, { status: 500 });
      }
    );
    expect(failing.status).toBe(500);
    expect(handlerCallCount.n).toBe(1);

    const retry = await withApiKey(
      makeRequest({
        authorization: `Bearer ${VALID_KEY}`,
        method: 'POST',
        idempotencyKey: IDEMPOTENCY_KEY,
        body: '{"businessName":"Acme"}',
      }),
      async () => {
        handlerCallCount.n += 1;
        return NextResponse.json({ data: { ok: true } }, { status: 201 });
      }
    );
    expect(retry.status).toBe(201); // retried fine — 500 was not cached
    expect(handlerCallCount.n).toBe(2);
    expect(retry.headers.get('X-Idempotent-Replay')).toBeNull();
  });

  it('a POST WITHOUT an Idempotency-Key executes every time (opt-in behavior preserved)', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };
    const handler = async () => {
      handlerCallCount.n += 1;
      return NextResponse.json({ data: {} }, { status: 201 });
    };

    await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}`, method: 'POST', body: '{"businessName":"Acme"}' }),
      handler
    );
    await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}`, method: 'POST', body: '{"businessName":"Acme"}' }),
      handler
    );
    expect(handlerCallCount.n).toBe(2);
  });
});
