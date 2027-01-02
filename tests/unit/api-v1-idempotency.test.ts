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

// In-memory ApiRequestIdempotency table for the durable (L2) store.
// mode.hideCount lets a test hide an existing row for the first N
// findUnique calls to simulate a concurrent insert race.
const durableDb = vi.hoisted(() => {
  const rows = new Map<string, {
    apiKeyId: string;
    idempotencyKey: string;
    requestHash: string | null;
    endpoint: string;
    statusCode: number;
    responseBody: string;
    createdAt: Date;
  }>();
  const mode = { lookupFails: false, createFails: false, hideCount: 0 };
  return { rows, mode };
});

vi.mock('@/lib/db', () => ({
  db: {
    apiRequestIdempotency: {
      findUnique: vi.fn(async ({ where }: { where: { apiKeyId_idempotencyKey: { apiKeyId: string; idempotencyKey: string } } }) => {
        if (durableDb.mode.lookupFails) throw new Error('db down');
        if (durableDb.mode.hideCount > 0) {
          durableDb.mode.hideCount -= 1;
          return null;
        }
        const { apiKeyId, idempotencyKey } = where.apiKeyId_idempotencyKey;
        return durableDb.rows.get(`${apiKeyId}:${idempotencyKey}`) ?? null;
      }),
      create: vi.fn(async ({ data }: { data: { apiKeyId: string; idempotencyKey: string } }) => {
        if (durableDb.mode.createFails) throw new Error('db down');
        const key = `${data.apiKeyId}:${data.idempotencyKey}`;
        if (durableDb.rows.has(key)) {
          const error = new Error('Unique constraint failed') as Error & { code?: string };
          error.code = 'P2002';
          throw error;
        }
        durableDb.rows.set(key, {
          requestHash: null,
          endpoint: '',
          statusCode: 200,
          responseBody: '',
          ...data,
          createdAt: new Date(),
        });
        return { id: `row-${key}`, ...data };
      }),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
  },
}));

import {
  withApiKey,
  API_VERSION,
  __resetV1RateLimiterForTests,
  __resetV1IdempotencyForTests,
} from '@/lib/api-v1/middleware';
import { verifyApiKey, recordApiKeyUsage } from '@/lib/api-key-service';
import {
  computeRequestHash,
  durableIdempotencyLookup,
  durableIdempotencyRecord,
  DURABLE_IDEMPOTENCY_TTL_MS,
} from '@/lib/api-v1/idempotency-store';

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
  durableDb.rows.clear();
  durableDb.mode.lookupFails = false;
  durableDb.mode.createFails = false;
  durableDb.mode.hideCount = 0;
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

// ─── Durable (L2) idempotency — ApiRequestIdempotency table ────────

describe('durable idempotency (L2) — replay across restarts', () => {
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

  it('replays from the DURABLE store after the in-process cache is lost (simulated restart)', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    const first = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(first.status).toBe(201);
    expect(handlerCallCount.n).toBe(1);

    // Simulate a process restart: in-process L1 is gone, the durable
    // table survives.
    __resetV1IdempotencyForTests();
    expect(durableDb.rows.size).toBe(1);

    const second = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(second.status).toBe(201);
    expect(handlerCallCount.n).toBe(1); // handler NOT re-executed
    expect(second.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(second.headers.get('X-API-Version')).toBe(String(API_VERSION));
    const secondBody = await second.json();
    expect(secondBody).toEqual({ data: { leadId: 'lead-1' } }); // same lead — no duplicate create
  });

  it('400 IDEMPOTENCY_KEY_REUSED after a restart when the same key carries a different body', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    __resetV1IdempotencyForTests();

    const second = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Other"}', handlerCallCount);
    expect(second.status).toBe(400);
    const body = await second.json();
    expect(body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(handlerCallCount.n).toBe(1);
  });

  it('does NOT persist 5xx durably — the same key can be retried after a restart', async () => {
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
    expect(durableDb.rows.size).toBe(0); // nothing was recorded

    __resetV1IdempotencyForTests();
    const retry = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(retry.status).toBe(201); // retried fine after the restart
    expect(handlerCallCount.n).toBe(2);
  });

  it('concurrent duplicate insert (P2002 loser) replays the winner\'s recorded response', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    __resetV1IdempotencyForTests();

    // Simulate the lost race: the pre-record lookup misses (the
    // winner's row is briefly invisible), this request's handler
    // runs, but the durable create loses the unique index — then the
    // re-read finds the winner's row.
    durableDb.mode.hideCount = 1;
    const loser = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(loser.status).toBe(201);
    expect(loser.headers.get('X-Idempotent-Replay')).toBe('true');
    const loserBody = await loser.json();
    expect(loserBody).toEqual({ data: { leadId: 'lead-1' } }); // the WINNER's response
  });

  it('degrades gracefully when the durable store errors (no 500, documented fail-open)', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const handlerCallCount = { n: 0 };

    const first = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(first.status).toBe(201);

    // The warm L1 still replays even when the DB is unreachable…
    durableDb.mode.lookupFails = true;
    durableDb.mode.createFails = true;
    const warmReplay = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(warmReplay.status).toBe(201);
    expect(warmReplay.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(handlerCallCount.n).toBe(1);

    // …and after a restart with the DB unreachable the request is
    // still SERVED (fail-open, same policy as usage recording). The
    // handler executes again in this degraded window — documented,
    // never a 500.
    __resetV1IdempotencyForTests();
    const degraded = await postWithKey(IDEMPOTENCY_KEY, '{"businessName":"Acme"}', handlerCallCount);
    expect(degraded.status).toBe(201);
    expect(handlerCallCount.n).toBe(2);
  });
});

describe('idempotency-store unit behavior', () => {
  it('computeRequestHash is stable for identical inputs and differs for any changed component', () => {
    const a = computeRequestHash('POST', '/api/v1/leads', 'hash-of-body');
    const b = computeRequestHash('POST', '/api/v1/leads', 'hash-of-body');
    expect(a).toBe(b);
    expect(computeRequestHash('POST', '/api/v1/leads', null)).not.toBe(a);
    expect(computeRequestHash('POST', '/api/v1/deals', 'hash-of-body')).not.toBe(a);
    expect(computeRequestHash('PUT', '/api/v1/leads', 'hash-of-body')).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('durableIdempotencyLookup treats a past-TTL row as absent (and purges it best-effort)', async () => {
    const { db } = await import('@/lib/db');
    durableDb.rows.set('key-1:stale-key-1234567890', {
      apiKeyId: 'key-1',
      idempotencyKey: 'stale-key-1234567890',
      requestHash: 'x',
      endpoint: '/api/v1/leads',
      statusCode: 201,
      responseBody: '{}',
      createdAt: new Date(Date.now() - (DURABLE_IDEMPOTENCY_TTL_MS + 60_000)),
    });
    const entry = await durableIdempotencyLookup('key-1', 'stale-key-1234567890');
    expect(entry).toBeNull();
    expect(db.apiRequestIdempotency.deleteMany).toHaveBeenCalled();
  });

  it('durableIdempotencyRecord reports conflict on P2002 and rethrows other errors', async () => {
    const outcome = await durableIdempotencyRecord({
      apiKeyId: 'key-1',
      idempotencyKey: 'fresh-key-1234567890',
      requestHash: null,
      endpoint: '/api/v1/leads',
      statusCode: 201,
      responseBody: '{}',
    });
    expect(outcome).toBe('recorded');

    const conflict = await durableIdempotencyRecord({
      apiKeyId: 'key-1',
      idempotencyKey: 'fresh-key-1234567890',
      requestHash: null,
      endpoint: '/api/v1/leads',
      statusCode: 201,
      responseBody: '{}',
    });
    expect(conflict).toBe('conflict');

    durableDb.mode.createFails = true;
    await expect(
      durableIdempotencyRecord({
        apiKeyId: 'key-1',
        idempotencyKey: 'another-key-123456789',
        requestHash: null,
        endpoint: '/api/v1/leads',
        statusCode: 201,
        responseBody: '{}',
      })
    ).rejects.toThrow('db down');
  });
});
