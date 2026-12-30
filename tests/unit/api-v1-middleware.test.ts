// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Public API v1 Middleware (NEW-07)
// Covers: Bearer extraction, 401/403/429 contracts, sliding-window
// rate limiting with Retry-After, fault-tolerant usage recording, the
// uniform error contract and X-Request-Id propagation.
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

import { withApiKey, __resetV1RateLimiterForTests } from '@/lib/api-v1/middleware';
import { verifyApiKey, recordApiKeyUsage } from '@/lib/api-key-service';

const mockVerify = verifyApiKey as ReturnType<typeof vi.fn>;
const mockRecordUsage = recordApiKeyUsage as ReturnType<typeof vi.fn>;

const VALID_KEY = 'aq_live_0123456789abcdef0123456789abcdef';

function makeRequest(options: { authorization?: string; method?: string } = {}): NextRequest {
  const headers: Record<string, string> = {};
  if (options.authorization !== undefined) headers.authorization = options.authorization;
  return new NextRequest('http://localhost/api/v1/leads', {
    method: options.method ?? 'GET',
    headers,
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
      scopes: ['leads.read'],
      status: 'active',
      rateLimitPerHour: 1000,
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetV1RateLimiterForTests();
  mockRecordUsage.mockResolvedValue(undefined);
});

describe('Bearer token extraction', () => {
  it('401 AUTHENTICATION_REQUIRED when the Authorization header is missing', async () => {
    const res = await withApiKey(makeRequest(), async () => NextResponse.json({ ok: true }));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(typeof body.error.message).toBe('string');
    expect(typeof body.error.requestId).toBe('string');
    expect(res.headers.get('X-Request-Id')).toBe(body.error.requestId);
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('401 AUTHENTICATION_REQUIRED for a non-Bearer scheme', async () => {
    const res = await withApiKey(
      makeRequest({ authorization: 'Basic dXNlcjpwYXNz' }),
      async () => NextResponse.json({ ok: true })
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('401 AUTHENTICATION_REQUIRED for a malformed key format', async () => {
    const res = await withApiKey(
      makeRequest({ authorization: 'Bearer not-an-aq-key' }),
      async () => NextResponse.json({ ok: true })
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('AUTHENTICATION_REQUIRED');
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('passes the raw key and required scope to verifyApiKey for a well-formed key', async () => {
    mockVerify.mockResolvedValue(validVerification());
    await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ ok: true }),
      { requiredScope: 'leads.read' }
    );
    expect(mockVerify).toHaveBeenCalledWith(VALID_KEY, 'leads.read');
  });
});

describe('key verification failures', () => {
  it.each(['invalid_key', 'revoked', 'expired', 'disabled'] as const)(
    '401 INVALID_API_KEY when verifyApiKey returns code %s',
    async (code) => {
      mockVerify.mockResolvedValue({ valid: false, error: 'no', code });
      const res = await withApiKey(
        makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
        async () => NextResponse.json({ ok: true })
      );
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error.code).toBe('INVALID_API_KEY');
    }
  );

  it('403 INSUFFICIENT_SCOPE when the key lacks the required scope', async () => {
    mockVerify.mockResolvedValue({
      valid: false,
      error: 'Insufficient scope: leads.write',
      code: 'scope_denied',
    });
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ ok: true }),
      { requiredScope: 'leads.write' }
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('429 RATE_LIMIT_EXCEEDED when the durable DB-side limit trips inside verifyApiKey', async () => {
    mockVerify.mockResolvedValue({ valid: false, error: 'Rate limit exceeded', code: 'rate_limited' });
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ ok: true })
    );
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('401 (fail closed) when verifyApiKey itself throws', async () => {
    mockVerify.mockRejectedValue(new Error('db down'));
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ ok: true })
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('INVALID_API_KEY');
  });

  it('never leaks key material in error responses', async () => {
    mockVerify.mockResolvedValue({ valid: false, error: 'Invalid API key', code: 'invalid_key' });
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ ok: true })
    );
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain(VALID_KEY);
  });
});

describe('success path', () => {
  it('invokes the handler with the tenant context from the key record', async () => {
    mockVerify.mockResolvedValue(
      validVerification({
        id: 'key-ctx',
        userId: 'user-ctx',
        orgId: 'org-ctx',
        scopes: ['leads.read', 'leads.write'],
      })
    );
    const handler = vi.fn(async (_req: unknown, _ctx: unknown) => NextResponse.json({ data: [] }));
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      handler as any
    );
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    const context = (handler.mock.calls[0] as unknown[])[1] as any;
    expect(context).toMatchObject({
      apiKeyId: 'key-ctx',
      userId: 'user-ctx',
      orgId: 'org-ctx',
      scopes: ['leads.read', 'leads.write'],
    });
    expect(typeof context.requestId).toBe('string');
    expect(res.headers.get('X-Request-Id')).toBe(context.requestId);
  });

  it('records usage with the endpoint and response status', async () => {
    mockVerify.mockResolvedValue(validVerification());
    await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}`, method: 'GET' }),
      async () => NextResponse.json({ data: [] })
    );
    expect(mockRecordUsage).toHaveBeenCalledTimes(1);
    const params = mockRecordUsage.mock.calls[0][0];
    expect(params.apiKeyId).toBe('key-1');
    expect(params.endpoint).toBe('/api/v1/leads');
    expect(params.method).toBe('GET');
    expect(params.statusCode).toBe(200);
  });

  it('tolerates recordApiKeyUsage failures — the request still succeeds', async () => {
    mockVerify.mockResolvedValue(validVerification());
    mockRecordUsage.mockRejectedValue(new Error('usage log down'));
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ data: [] })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
  });

  it('500 INTERNAL_ERROR with the uniform contract when the handler throws', async () => {
    mockVerify.mockResolvedValue(validVerification());
    const res = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => {
        throw new Error('boom');
      }
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(typeof body.error.requestId).toBe('string');
    expect(res.headers.get('X-Request-Id')).toBe(body.error.requestId);
  });
});

describe('in-memory sliding-window rate limit', () => {
  it('429 with Retry-After once the hourly limit is exceeded (N+1th request)', async () => {
    mockVerify.mockResolvedValue(validVerification({ id: 'limited-key', rateLimitPerHour: 3 }));

    const results: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await withApiKey(
        makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
        async () => NextResponse.json({ data: [] })
      );
      results.push(res.status);
    }
    expect(results).toEqual([200, 200, 200, 429]);

    // Fire the 429 again to inspect headers.
    const limited = await withApiKey(
      makeRequest({ authorization: `Bearer ${VALID_KEY}` }),
      async () => NextResponse.json({ data: [] })
    );
    const body = await limited.json();
    expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    const retryAfter = Number(limited.headers.get('Retry-After'));
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3600);
  });

  it('rate limit windows are per API key, not global', async () => {
    const keyA = `aq_live_${'a'.repeat(40)}`;
    const keyB = `aq_live_${'b'.repeat(40)}`;
    mockVerify.mockImplementation(async (rawKey: string) =>
      validVerification({
        id: rawKey === keyA ? 'key-a' : 'key-b',
        rateLimitPerHour: rawKey === keyA ? 1 : 100,
      })
    );

    const call = async (key: string) =>
      withApiKey(
        makeRequest({ authorization: `Bearer ${key}` }),
        async () => NextResponse.json({ data: [] })
      );

    expect((await call(keyA)).status).toBe(200);
    expect((await call(keyA)).status).toBe(429); // key-a exhausted
    expect((await call(keyB)).status).toBe(200); // key-b unaffected
  });
});
