// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 Middleware (NEW-07 / GitHub #213)
//
// `withApiKey(request, handler, options)` wraps a v1 route handler with:
//   1. Bearer token extraction (Authorization: Bearer aq_live_…/aq_test_…)
//   2. Key verification via the EXISTING verifyApiKey (status, expiry
//      display, revocation, workspace membership, scope — all reused)
//   3. An in-memory sliding-window rate limit per API key, driven by
//      the key's rateLimitPerHour
//   4. Fault-tolerant usage recording via the EXISTING recordApiKeyUsage
//   5. A uniform error contract:
//        { error: { code: string, message: string, requestId: string } }
//      Every response (success and error) carries X-Request-Id.
//
// This is deliberately SEPARATE from src/lib/api-key-middleware.ts
// (withApiKeyAuth): the v1 public API has its own documented error
// contract and response shape, while both middlewares authenticate
// against the SAME verifyApiKey so key status/expiry/revocation can
// never diverge.
//
// RATE LIMITER SCOPE: the sliding window is a plain in-process Map and
// therefore process-lifetime only (single Next.js server instance;
// resets on restart, not shared across replicas). The durable
// ApiKeyUsage-based limit inside verifyApiKey remains the authoritative
// cross-process backstop — this in-memory window adds fast, honest 429s
// with Retry-After without weakening anything.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import {
  verifyApiKey,
  recordApiKeyUsage,
  isValidKeyFormat,
  type ApiKeyScope,
} from '@/lib/api-key-service';

export type { ApiKeyScope } from '@/lib/api-key-service';

/** Context derived from the verified API key. Handlers MUST scope every
 *  query from these fields — this is the tenant boundary for v1. */
export interface ApiKeyContext {
  apiKeyId: string;
  userId: string;
  orgId: string | null;
  environment: string;
  scopes: string[];
  rateLimitPerHour: number;
  requestId: string;
}

export interface WithApiKeyOptions {
  /** Required ApiKeyScope; 'admin' scope always satisfies it. */
  requiredScope?: ApiKeyScope;
}

// ===== IN-MEMORY SLIDING WINDOW RATE LIMITER (process-lifetime only) =====

const RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
/** Map<apiKeyId, request-start timestamps (epoch ms) inside the window>. */
const rateWindows = new Map<string, number[]>();

function pruneWindow(timestamps: number[], now: number): number[] {
  const cutoff = now - RATE_WINDOW_MS;
  return timestamps.filter((ts) => ts > cutoff);
}

/**
 * Record a request and report whether the key is over its hourly limit.
 * Returns the Retry-After hint (seconds until the oldest in-window slot
 * expires) when limited, or null when allowed.
 */
function consumeRateLimitSlot(
  apiKeyId: string,
  limitPerHour: number,
  now: number
): number | null {
  // A non-positive configured limit means "no explicit in-memory cap"
  // (no plan produces one) — the durable DB-side check in verifyApiKey
  // still applies. Never weaken: we only ever skip, never raise limits.
  if (!Number.isFinite(limitPerHour) || limitPerHour <= 0) return null;

  const window = pruneWindow(rateWindows.get(apiKeyId) ?? [], now);
  if (window.length >= limitPerHour) {
    rateWindows.set(apiKeyId, window);
    const oldest = window[0];
    const retryAfterMs = Math.max(1, oldest + RATE_WINDOW_MS - now);
    return Math.ceil(retryAfterMs / 1000);
  }
  window.push(now);
  rateWindows.set(apiKeyId, window);
  return null;
}

/** Test-only: clear the in-memory rate windows between test cases. */
export function __resetV1RateLimiterForTests(): void {
  rateWindows.clear();
}

// ===== ERROR CONTRACT =====

export function v1Error(
  status: number,
  code: string,
  message: string,
  requestId: string,
  extraHeaders?: Record<string, string>
): NextResponse {
  return NextResponse.json(
    { error: { code, message, requestId } },
    { status, headers: { 'X-Request-Id': requestId, ...(extraHeaders ?? {}) } }
  );
}

// ===== MIDDLEWARE =====

/**
 * Wrap a v1 route handler with API key authentication, scope enforcement,
 * rate limiting, and usage recording.
 *
 * The handler receives (request, apiKeyContext). Every response — success
 * or error — carries the X-Request-Id header, and errors use the uniform
 * { error: { code, message, requestId } } contract.
 */
export async function withApiKey(
  request: NextRequest,
  handler: (request: NextRequest, context: ApiKeyContext) => Promise<NextResponse>,
  options?: WithApiKeyOptions
): Promise<NextResponse> {
  const requestId = randomUUID();
  const startedAt = Date.now();

  // 1. Bearer token extraction
  const authHeader = request.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return v1Error(
      401,
      'AUTHENTICATION_REQUIRED',
      'Missing Authorization header. Use: Authorization: Bearer <api-key>.',
      requestId
    );
  }
  const rawKey = authHeader.slice('Bearer '.length).trim();
  if (!rawKey || !isValidKeyFormat(rawKey)) {
    return v1Error(
      401,
      'AUTHENTICATION_REQUIRED',
      'Malformed API key. Expected a Bearer token with an aq_live_… or aq_test_… key.',
      requestId
    );
  }

  // 2. Verify the key (existing service handles status/revocation/
  //    workspace-membership/scope and its own durable rate check).
  let verification: Awaited<ReturnType<typeof verifyApiKey>>;
  try {
    verification = await verifyApiKey(rawKey, options?.requiredScope);
  } catch {
    // Fail closed: verification infrastructure failure must not serve data.
    return v1Error(401, 'INVALID_API_KEY', 'API key could not be verified.', requestId);
  }

  if (!verification.valid) {
    const { code } = verification;
    if (code === 'scope_denied') {
      return v1Error(
        403,
        'INSUFFICIENT_SCOPE',
        `This API key does not have the required scope: ${options?.requiredScope ?? '(none)'}.`,
        requestId
      );
    }
    if (code === 'rate_limited') {
      // Durable DB-side limit tripped — advise waiting out the window.
      return v1Error(
        429,
        'RATE_LIMIT_EXCEEDED',
        'Rate limit exceeded for this API key. Try again later.',
        requestId,
        { 'Retry-After': String(RATE_WINDOW_MS / 1000) }
      );
    }
    // invalid_key / revoked / expired / disabled — all "not a usable key".
    return v1Error(401, 'INVALID_API_KEY', 'Invalid, revoked, expired or disabled API key.', requestId);
  }

  const apiKey = verification.apiKey;

  // 3. In-memory sliding window rate limit (fast 429 + Retry-After).
  const retryAfterSeconds = consumeRateLimitSlot(apiKey.id, apiKey.rateLimitPerHour, Date.now());
  if (retryAfterSeconds !== null) {
    return v1Error(
      429,
      'RATE_LIMIT_EXCEEDED',
      `Rate limit of ${apiKey.rateLimitPerHour} requests/hour exceeded for this API key. Retry after ${retryAfterSeconds}s.`,
      requestId,
      { 'Retry-After': String(retryAfterSeconds) }
    );
  }

  const context: ApiKeyContext = {
    apiKeyId: apiKey.id,
    userId: apiKey.userId,
    orgId: apiKey.orgId,
    environment: apiKey.environment,
    scopes: apiKey.scopes,
    rateLimitPerHour: apiKey.rateLimitPerHour,
    requestId,
  };

  // 4. Run the handler.
  let response: NextResponse;
  try {
    response = await handler(request, context);
  } catch (error) {
    console.error('[api-v1] handler error:', error);
    response = v1Error(500, 'INTERNAL_ERROR', 'Unexpected server error.', requestId);
  }

  // 5. Fault-tolerant usage recording — a logging failure must NEVER
  //    fail the request (recordApiKeyUsage already swallows its own
  //    errors; the try/catch here is belt-and-braces for rejections).
  const responseTime = Date.now() - startedAt;
  try {
    await recordApiKeyUsage({
      apiKeyId: apiKey.id,
      userId: apiKey.userId,
      endpoint: new URL(request.url).pathname,
      method: request.method,
      statusCode: response.status,
      responseTime,
      // INFRA-001: X-Real-IP is overwritten by the proxy; XFF is spoofable.
      ipAddress: request.headers.get('x-real-ip')?.trim() || undefined,
    });
  } catch {
    // Never fail the request because of usage logging.
  }

  // 6. Stamp the request id on every response (idempotent if the
  //    handler already set one).
  if (!response.headers.get('X-Request-Id')) {
    response.headers.set('X-Request-Id', requestId);
  }
  return response;
}
