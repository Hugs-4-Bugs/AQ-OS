// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Public API v1 Durable Idempotency Store (NEW-07 /
// mandate §18 / W4-D)
//
// Backs the middleware's Idempotency-Key replay with the
// ApiRequestIdempotency table so replays survive restarts and span
// replicas (the in-process Map in middleware.ts remains as a fast
// L1 path).
//
// Semantics (mirrors the documented PUBLIC-API contract):
//   - A row is recorded only AFTER a handler returns 2xx/4xx (never
//     5xx — a client may legitimately retry the same key then).
//   - Replaying requires (apiKeyId, idempotencyKey) AND an identical
//     requestHash; the same key with a different method/path/body is
//     key REUSE (HTTP 400), not a replay.
//   - TTL: rows older than 24h are treated as absent and purged
//     opportunistically on record.
//   - Failure philosophy: these helpers THROW on DB errors; the
//     middleware catches and degrades to the in-process cache
//     (documented, same fail-open policy as usage recording).
// ═══════════════════════════════════════════════════════════════════

import { createHash } from 'crypto';
import { db } from '@/lib/db';

/** How long a recorded response is replayed for the same key. */
export const DURABLE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/** A replayable stored response. */
export interface DurableIdempotencyEntry {
  requestHash: string | null;
  endpoint: string;
  statusCode: number;
  responseBody: string;
}

/**
 * Request identity for reuse detection: sha256 of method + '\n' +
 * path + '\n' + bodyHash ('' when no body). Kept stable — do NOT
 * change without a schema-level migration story.
 */
export function computeRequestHash(
  method: string,
  path: string,
  bodyHash: string | null
): string {
  return createHash('sha256')
    .update(`${method}\n${path}\n${bodyHash ?? ''}`)
    .digest('hex');
}

/** Detect a Prisma unique-constraint violation (P2002) — same
 * convention as credit-service.ts. */
function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Look up a fresh replay entry for (apiKeyId, idempotencyKey).
 * A stale (past-TTL) row is deleted best-effort and treated as
 * absent. Returns null when there is nothing to replay.
 */
export async function durableIdempotencyLookup(
  apiKeyId: string,
  idempotencyKey: string
): Promise<DurableIdempotencyEntry | null> {
  const row = await db.apiRequestIdempotency.findUnique({
    where: {
      apiKeyId_idempotencyKey: { apiKeyId, idempotencyKey },
    },
    select: {
      requestHash: true,
      endpoint: true,
      statusCode: true,
      responseBody: true,
      createdAt: true,
    },
  });
  if (!row) return null;

  if (Date.now() - row.createdAt.getTime() > DURABLE_IDEMPOTENCY_TTL_MS) {
    // Stale row: purge (scoped to this key + still-stale only) and
    // treat as absent so the handler executes again.
    try {
      await db.apiRequestIdempotency.deleteMany({
        where: {
          apiKeyId,
          idempotencyKey,
          createdAt: { lt: new Date(Date.now() - DURABLE_IDEMPOTENCY_TTL_MS) },
        },
      });
    } catch {
      // Best-effort purge — absence semantics already hold.
    }
    return null;
  }

  return {
    requestHash: row.requestHash,
    endpoint: row.endpoint,
    statusCode: row.statusCode,
    responseBody: row.responseBody,
  };
}

/**
 * Persist a replayable response. Returns:
 *   - 'recorded'  — this response is now the replay source;
 *   - 'conflict'   — a concurrent request with the same key won the
 *                    unique index; the caller MUST re-read and decide
 *                    between replaying the winner's response (matching
 *                    requestHash) and failing with key reuse.
 */
export async function durableIdempotencyRecord(params: {
  apiKeyId: string;
  idempotencyKey: string;
  requestHash: string | null;
  endpoint: string;
  statusCode: number;
  responseBody: string;
}): Promise<'recorded' | 'conflict'> {
  try {
    await db.apiRequestIdempotency.create({ data: params });
    return 'recorded';
  } catch (error) {
    if (isUniqueConstraintViolation(error)) return 'conflict';
    throw error;
  }
}

/**
 * Opportunistic TTL purge. Called with ~2% probability after a
 * successful record — bounded amortized cost, no dedicated cron
 * needed. Best-effort: failures are swallowed.
 */
export async function durableIdempotencyPurgeOlderThanTtl(): Promise<void> {
  try {
    await db.apiRequestIdempotency.deleteMany({
      where: { createdAt: { lt: new Date(Date.now() - DURABLE_IDEMPOTENCY_TTL_MS) } },
    });
  } catch {
    // Best-effort — a missed purge only delays row expiry, and
    // lookups independently treat stale rows as absent.
  }
}
