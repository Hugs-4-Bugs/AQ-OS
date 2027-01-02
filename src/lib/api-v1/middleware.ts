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
//
// API VERSIONING (documented in docs/06-api-reference/PUBLIC-API.md):
//   - The public API is versioned by URI path: /api/v1/*.
//   - Every response carries X-API-Version: 1.
//   - Within a version, changes are additive-only (new optional fields,
//     new endpoints, new event types). Breaking changes ship ONLY in a
//     new /api/v2 path; v1 keeps serving with deprecation notice.
//
// IDEMPOTENCY: POST handlers may honor an Idempotency-Key header.
// Replay is two-layer: an in-process Map (fast L1, below) backed by
// the durable ApiRequestIdempotency table (L2 — survives restarts
// and spans replicas; see ./idempotency-store.ts and the additive
// migration 20270102070000_api_request_idempotency). When the
// durable store is unavailable, the middleware degrades to
// in-process-only replay — the same fail-open policy as usage
// recording. Contract documented in PUBLIC-API.md §5.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { randomUUID, createHash } from 'crypto';
import {
  verifyApiKey,
  recordApiKeyUsage,
  isValidKeyFormat,
  type ApiKeyScope,
} from '@/lib/api-key-service';
import {
  computeRequestHash,
  durableIdempotencyLookup,
  durableIdempotencyRecord,
  durableIdempotencyPurgeOlderThanTtl,
  type DurableIdempotencyEntry,
} from './idempotency-store';

export type { ApiKeyScope } from '@/lib/api-key-service';

/** Current public API major version (URI path /api/v1, X-API-Version: 1). */
export const API_VERSION = 1 as const;

/** How long a cached idempotent response is replayed for the same key. */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
/** Bound the replay cache so it can never grow unbounded. */
const IDEMPOTENCY_MAX_ENTRIES = 1000;
/** Idempotency-Key charset: 8–128 printable ASCII chars, no whitespace. */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{8,128}$/;
/** Amortized TTL-purge probability per successful durable record. */
const DURABLE_PURGE_PROBABILITY = 0.02;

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

// ===== IN-PROCESS IDEMPOTENCY REPLAY CACHE (POST only) =====

interface IdempotencyCacheEntry {
  cachedAt: number;
  requestMethod: string;
  requestPath: string;
  requestBodyHash: string | null;
  status: number;
  bodyJson: string;
}

/**
 * Map<`${apiKeyId}:${idempotencyKey}`, cached response>.
 * Insertion-ordered: the oldest entry is evicted at
 * IDEMPOTENCY_MAX_ENTRIES (simple FIFO bound — a replayed key is
 * re-inserted fresh, so frequently-replayed keys stay cached).
 */
const idempotencyCache = new Map<string, IdempotencyCacheEntry>();

function cacheKey(apiKeyId: string, idempotencyKey: string): string {
  return `${apiKeyId}:${idempotencyKey}`;
}

function hashRequestBody(body: string | null): string | null {
  if (body === null) return null;
  return createHash('sha256').update(body).digest('hex');
}

function pruneIdempotencyCache(now: number): void {
  for (const [key, entry] of idempotencyCache) {
    if (now - entry.cachedAt > IDEMPOTENCY_TTL_MS) {
      idempotencyCache.delete(key);
    } else {
      break; // entries are roughly time-ordered; stop at the first fresh one
    }
  }
  while (idempotencyCache.size > IDEMPOTENCY_MAX_ENTRIES) {
    const oldest = idempotencyCache.keys().next().value;
    if (oldest === undefined) break;
    idempotencyCache.delete(oldest);
  }
}

/** Test-only: clear the idempotency replay cache between test cases. */
export function __resetV1IdempotencyForTests(): void {
  idempotencyCache.clear();
}

/** Extract and validate the Idempotency-Key header, if present. */
function extractIdempotencyKey(request: NextRequest): string | null | 'INVALID' {
  const raw = request.headers.get('idempotency-key');
  if (raw === null) return null;
  const key = raw.trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) return 'INVALID';
  return key;
}

async function readBodyForIdempotency(request: Request): Promise<string | null> {
  try {
    const text = await request.text();
    return text === '' ? null : text;
  } catch {
    return null;
  }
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
    {
      status,
      headers: {
        'X-Request-Id': requestId,
        'X-API-Version': String(API_VERSION),
        ...(extraHeaders ?? {}),
      },
    }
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

  // 4. Idempotency-Key handling (POST only, opt-in via header).
  //    L1: in-process map. L2: durable ApiRequestIdempotency table
  //    (replays survive restarts and span replicas).
  const requestPath = new URL(request.url).pathname;
  const idempotencyKey = extractIdempotencyKey(request);
  if (idempotencyKey === 'INVALID') {
    return v1Error(
      400,
      'IDEMPOTENCY_KEY_INVALID',
      'Idempotency-Key must be 8-128 printable ASCII characters with no whitespace.',
      requestId
    );
  }

  let idempotencyBodyHash: string | null = null;
  if (idempotencyKey !== null && request.method === 'POST') {
    // Read the body from a CLONE so the handler can still consume the
    // original request body.
    idempotencyBodyHash = hashRequestBody(await readBodyForIdempotency(request.clone()));
    const cached = idempotencyCache.get(cacheKey(apiKey.id, idempotencyKey));
    if (cached) {
      if (
        cached.requestMethod !== request.method ||
        cached.requestPath !== requestPath ||
        cached.requestBodyHash !== idempotencyBodyHash
      ) {
        return v1Error(
          400,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different request (method, path or body differs). Use a new key.',
          requestId
        );
      }
      const replayed = NextResponse.json(JSON.parse(cached.bodyJson) as unknown, {
        status: cached.status,
        headers: {
          'X-Request-Id': requestId,
          'X-API-Version': String(API_VERSION),
          'X-Idempotent-Replay': 'true',
        },
      });
      return replayed;
    }

    // L1 miss — consult the durable store (cross-restart, cross-
    // replica). A DB error degrades to in-process semantics rather
    // than failing the request.
    let durableEntry: DurableIdempotencyEntry | null = null;
    try {
      durableEntry = await durableIdempotencyLookup(apiKey.id, idempotencyKey);
    } catch {
      durableEntry = null;
    }
    if (durableEntry) {
      const requestHash = computeRequestHash(request.method, requestPath, idempotencyBodyHash);
      if (durableEntry.requestHash !== requestHash) {
        return v1Error(
          400,
          'IDEMPOTENCY_KEY_REUSED',
          'This Idempotency-Key was already used with a different request (method, path or body differs). Use a new key.',
          requestId
        );
      }
      const replayed = NextResponse.json(JSON.parse(durableEntry.responseBody) as unknown, {
        status: durableEntry.statusCode,
        headers: {
          'X-Request-Id': requestId,
          'X-API-Version': String(API_VERSION),
          'X-Idempotent-Replay': 'true',
        },
      });
      return replayed;
    }
  }

  // 5. Run the handler.
  let response: NextResponse;
  try {
    response = await handler(request, context);
  } catch (error) {
    console.error('[api-v1] handler error:', error);
    response = v1Error(500, 'INTERNAL_ERROR', 'Unexpected server error.', requestId);
  }

  // 5b. Cache the response for idempotent replay. Only 2xx/4xx
  //     responses are cached: a 5xx or a rate-limit/auth error must
  //     not poison the key (the client may legitimately retry the
  //     same key). L1 = in-process Map; L2 = durable
  //     ApiRequestIdempotency row (additive table, W4-D).
  if (idempotencyKey !== null && request.method === 'POST' && response.status >= 200 && response.status < 500) {
    try {
      const bodyText = await response.clone().text();
      const now = Date.now();
      const requestHash = computeRequestHash(request.method, requestPath, idempotencyBodyHash);

      let cacheStatus = response.status;
      let cacheBodyJson = bodyText;
      let cacheInL1 = true;

      try {
        const outcome = await durableIdempotencyRecord({
          apiKeyId: apiKey.id,
          idempotencyKey,
          requestHash,
          endpoint: requestPath,
          statusCode: response.status,
          responseBody: bodyText,
        });
        if (outcome === 'conflict') {
          // A concurrent request with the same key won the unique
          // index while this handler ran. Re-read the winner's row:
          // same request → replay the winner's response; different
          // request → the key was reused (400, nothing cached — the
          // durable row already governs future retries).
          const winner = await durableIdempotencyLookup(apiKey.id, idempotencyKey).catch(() => null);
          if (winner && winner.requestHash === requestHash) {
            response = NextResponse.json(JSON.parse(winner.responseBody) as unknown, {
              status: winner.statusCode,
              headers: {
                'X-Request-Id': requestId,
                'X-API-Version': String(API_VERSION),
                'X-Idempotent-Replay': 'true',
              },
            });
            cacheStatus = winner.statusCode;
            cacheBodyJson = winner.responseBody;
          } else {
            response = v1Error(
              400,
              'IDEMPOTENCY_KEY_REUSED',
              'This Idempotency-Key was already used with a different request (method, path or body differs). Use a new key.',
              requestId
            );
            cacheInL1 = false;
          }
        } else if (Math.random() < DURABLE_PURGE_PROBABILITY) {
          await durableIdempotencyPurgeOlderThanTtl().catch(() => {});
        }
      } catch {
        // Durable store unavailable — L1 below still applies
        // (documented degradation).
      }

      if (cacheInL1) {
        pruneIdempotencyCache(now);
        idempotencyCache.delete(cacheKey(apiKey.id, idempotencyKey));
        idempotencyCache.set(cacheKey(apiKey.id, idempotencyKey), {
          cachedAt: now,
          requestMethod: request.method,
          requestPath,
          requestBodyHash: idempotencyBodyHash,
          status: cacheStatus,
          bodyJson: cacheBodyJson,
        });
      }
    } catch {
      // Caching is best-effort — never fail the response because of it.
    }
  }

  // 6. Fault-tolerant usage recording — a logging failure must NEVER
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

  // 7. Stamp the request id and API version on every response
  //    (idempotent if the handler already set one).
  if (!response.headers.get('X-Request-Id')) {
    response.headers.set('X-Request-Id', requestId);
  }
  response.headers.set('X-API-Version', String(API_VERSION));
  return response;
}
