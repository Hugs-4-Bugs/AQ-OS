// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Outbound Webhook Service (NEW-07 / GitHub #213)
//
// Webhook platform: registration, event subscriptions, secret rotation,
// signed delivery with retries, idempotency, ordering, duplicate-event
// handling, replay/recovery, and delivery logs.
//
// SECURITY MODEL
//   - Secrets are 64-hex-char random values, stored ONLY as
//     AES-256-GCM ciphertext (encryptCredential); plaintext is returned
//     EXACTLY ONCE (on register / rotate) and never retrievable again.
//   - Endpoint URLs must be https:// — plaintext http:// is rejected.
//   - Every payload is signed: HMAC-SHA256(secret,
//     `${eventId}.${timestamp}.${payload}`) sent as X-AQOS-Signature
//     (hex) with X-AQOS-Timestamp, X-AQOS-Event and X-AQOS-Delivery-Id.
//     Receivers verify with verifyWebhookSignature() (constant-time).
//
// DELIVERY SEMANTICS
//   - At-least-once: publishEvent creates a WebhookDelivery per
//     (endpoint, event); a duplicate (endpointId, eventId) insert is
//     caught and skipped, so receivers MUST dedupe on eventId.
//   - Ordering: per-endpoint monotonic `sequence` (best effort, max+1).
//   - Retries: exponential backoff 30s * 2^(attempts-1), capped at 1h,
//     max 6 attempts → status 'dead'. Endpoints with 10 consecutive
//     failures are auto-paused (pausedReason explains why).
//   - processDueDeliveries NEVER performs network I/O on its own: the
//     fetch implementation MUST be injected by the caller (tests inject
//     fakes; the replay route passes the platform `fetch` explicitly).
// ═══════════════════════════════════════════════════════════════════

import crypto from 'crypto';
import { db } from '@/lib/db';
import { encryptCredential, decryptCredential } from '@/lib/crypto/encryption';

// ===== EVENT CATALOG =====

/**
 * Webhook event catalog. Payload shapes (all JSON-serializable):
 *
 * lead.created      → { id, businessName, stage, source, city?, country?, niche?, createdAt }
 * lead.stage_changed→ { id, fromStage, toStage, changedAt }
 * deal.won          → { id, leadId?, title?, finalPrice?, currency?, status, changedAt }
 * deal.lost         → { id, leadId?, title?, finalPrice?, currency?, status, changedAt }
 */
export const WEBHOOK_EVENT_TYPES = [
  'lead.created',
  'lead.stage_changed',
  'deal.won',
  'deal.lost',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export function isWebhookEventType(value: string): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value);
}

// ===== EVENT VERSIONING =====

/**
 * Version of the webhook event payload contract. Bumped ONLY on a
 * breaking payload change (field removed/renamed/retyped). Additive
 * fields are added WITHOUT a version bump, per the versioning policy
 * in docs/06-api-reference/PUBLIC-API.md.
 *
 * Delivered as the X-AQOS-Event-Version header on every delivery so
 * receivers can branch on the contract without parsing the body.
 */
export const WEBHOOK_EVENT_VERSION = 1 as const;

// ===== TUNING CONSTANTS =====

const SECRET_BYTES = 32; // 64 hex chars
const MAX_ATTEMPTS = 6;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 60 * 60; // 1 hour
const DELIVERY_TIMEOUT_MS = 10_000;
const AUTO_PAUSE_FAILURES = 10;
const DEFAULT_BATCH_LIMIT = 50;
const LAST_ERROR_MAX_CHARS = 500;
const RESPONSE_SNIPPET_MAX_CHARS = 200;
const LOG_MAX_LIMIT = 100;

export type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

// ===== SIGNATURE =====

/**
 * Compute the delivery signature: HMAC-SHA256 over the exact string
 * `${eventId}.${timestamp}.${payload}` (payload = the raw JSON body).
 * Receivers recompute the same string from the X-AQOS-* headers and
 * the raw request body, then compare in constant time with
 * verifyWebhookSignature().
 */
export function computeWebhookSignature(
  secret: string,
  eventId: string,
  timestamp: number,
  payload: string
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${eventId}.${timestamp}.${payload}`)
    .digest('hex');
}

/**
 * Constant-time signature verification for RECEIVERS.
 *
 * Recipe (also shown in the dashboard Webhooks tab docs blurb):
 *   1. Read the raw request body as text (do not re-serialize JSON).
 *   2. Take X-AQOS-Event (eventId), X-AQOS-Timestamp and X-AQOS-Signature.
 *   3. expected = HMAC-SHA256(secret, `${eventId}.${timestamp}.${body}`) hex.
 *   4. Compare with this function (crypto.timingSafeEqual) — reject on
 *      any mismatch or missing header.
 */
export function verifyWebhookSignature(
  secret: string,
  eventId: string,
  timestamp: number,
  payload: string,
  signatureHex: string
): boolean {
  try {
    const expected = computeWebhookSignature(secret, eventId, timestamp, payload);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signatureHex, 'utf8');
    if (a.length !== b.length) return false; // timingSafeEqual throws otherwise
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ===== REGISTRATION / MANAGEMENT =====

export class WebhookServiceError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function assertHttpsUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookServiceError(400, 'INVALID_URL', `"${url}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new WebhookServiceError(
      400,
      'INVALID_URL',
      'Webhook endpoint URLs must use https:// (http:// is rejected — payloads contain business data).'
    );
  }
}

function assertValidEvents(events: string[]): WebhookEventType[] {
  if (!Array.isArray(events) || events.length === 0) {
    throw new WebhookServiceError(400, 'INVALID_EVENTS', 'events must be a non-empty array of event types.');
  }
  const invalid = events.filter((e) => !isWebhookEventType(e));
  if (invalid.length > 0) {
    throw new WebhookServiceError(
      400,
      'INVALID_EVENTS',
      `Unknown event type(s): ${invalid.join(', ')}. Valid: ${WEBHOOK_EVENT_TYPES.join(', ')}.`
    );
  }
  return events as WebhookEventType[];
}

/** Safe endpoint projection — NEVER includes secretEncrypted or the secret. */
const ENDPOINT_SAFE_SELECT = {
  id: true,
  userId: true,
  orgId: true,
  url: true,
  description: true,
  events: true,
  status: true,
  pausedReason: true,
  consecutiveFailures: true,
  lastSuccessAt: true,
  lastFailureAt: true,
  lastRotatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

type EndpointRow = {
  id: string;
  userId: string;
  orgId: string | null;
  url: string;
  description: string | null;
  events: string;
  status: string;
  pausedReason: string | null;
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastRotatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

function serializeEndpoint(endpoint: EndpointRow) {
  let events: string[] = [];
  try {
    const parsed = JSON.parse(endpoint.events || '[]');
    if (Array.isArray(parsed)) events = parsed.filter((e) => typeof e === 'string');
  } catch {
    events = [];
  }
  return {
    id: endpoint.id,
    url: endpoint.url,
    description: endpoint.description,
    events,
    status: endpoint.status,
    pausedReason: endpoint.pausedReason,
    consecutiveFailures: endpoint.consecutiveFailures,
    lastSuccessAt: endpoint.lastSuccessAt?.toISOString() ?? null,
    lastFailureAt: endpoint.lastFailureAt?.toISOString() ?? null,
    lastRotatedAt: endpoint.lastRotatedAt?.toISOString() ?? null,
    createdAt: endpoint.createdAt.toISOString(),
    updatedAt: endpoint.updatedAt.toISOString(),
  };
}

export interface RegisterWebhookEndpointParams {
  userId: string;
  orgId?: string | null;
  url: string;
  events: string[];
  description?: string;
}

/**
 * Register a webhook endpoint. The signing secret is generated here,
 * stored encrypted (AES-256-GCM), and returned in plaintext EXACTLY
 * ONCE — there is no way to retrieve it afterwards.
 */
export async function registerWebhookEndpoint(
  params: RegisterWebhookEndpointParams
): Promise<{ endpoint: ReturnType<typeof serializeEndpoint>; secret: string }> {
  if (typeof params.url !== 'string' || !params.url.trim()) {
    throw new WebhookServiceError(400, 'INVALID_URL', 'url is required.');
  }
  const url = params.url.trim();
  assertHttpsUrl(url);
  const events = assertValidEvents(params.events);
  const description =
    typeof params.description === 'string' && params.description.trim()
      ? params.description.trim().slice(0, 500)
      : null;

  const secret = crypto.randomBytes(SECRET_BYTES).toString('hex');
  const secretEncrypted = encryptCredential(secret);

  const endpoint = await db.webhookEndpoint.create({
    data: {
      userId: params.userId,
      orgId: params.orgId ?? null,
      url,
      description,
      events: JSON.stringify(events),
      secretEncrypted,
      status: 'active',
      consecutiveFailures: 0,
    },
    select: ENDPOINT_SAFE_SELECT,
  });

  return { endpoint: serializeEndpoint(endpoint), secret };
}

async function getOwnedEndpointOrThrow(endpointId: string, userId: string): Promise<EndpointRow> {
  const endpoint = await db.webhookEndpoint.findFirst({
    where: { id: endpointId, userId },
    select: { ...ENDPOINT_SAFE_SELECT, secretEncrypted: true },
  });
  if (!endpoint) {
    throw new WebhookServiceError(404, 'NOT_FOUND', 'Webhook endpoint not found.');
  }
  return endpoint;
}

/**
 * Rotate the endpoint's signing secret. The new secret is returned in
 * plaintext EXACTLY ONCE; the old secret stops working immediately.
 */
export async function rotateWebhookSecret(
  endpointId: string,
  userId: string
): Promise<{ endpointId: string; secret: string; lastRotatedAt: string }> {
  await getOwnedEndpointOrThrow(endpointId, userId);
  const secret = crypto.randomBytes(SECRET_BYTES).toString('hex');
  const secretEncrypted = encryptCredential(secret);
  const updated = await db.webhookEndpoint.update({
    where: { id: endpointId },
    data: { secretEncrypted, lastRotatedAt: new Date() },
    select: { lastRotatedAt: true },
  });
  return {
    endpointId,
    secret,
    lastRotatedAt: (updated.lastRotatedAt ?? new Date()).toISOString(),
  };
}

/** List endpoints for a user. Secrets (encrypted or plaintext) are never included. */
export async function listWebhookEndpoints(
  userId: string
): Promise<ReturnType<typeof serializeEndpoint>[]> {
  const endpoints = await db.webhookEndpoint.findMany({
    where: { userId },
    select: ENDPOINT_SAFE_SELECT,
    orderBy: { createdAt: 'desc' },
  });
  return endpoints.map(serializeEndpoint);
}

export async function getWebhookEndpoint(endpointId: string, userId: string) {
  const endpoint = await getOwnedEndpointOrThrow(endpointId, userId);
  return serializeEndpoint(endpoint);
}

export interface UpdateWebhookEndpointParams {
  endpointId: string;
  userId: string;
  url?: string;
  events?: string[];
  description?: string;
}

export async function updateWebhookEndpoint(params: UpdateWebhookEndpointParams) {
  const existing = await getOwnedEndpointOrThrow(params.endpointId, params.userId);
  const data: Record<string, unknown> = {};

  if (params.url !== undefined) {
    if (typeof params.url !== 'string' || !params.url.trim()) {
      throw new WebhookServiceError(400, 'INVALID_URL', 'url must be a non-empty string.');
    }
    const url = params.url.trim();
    assertHttpsUrl(url);
    data.url = url;
  }
  if (params.events !== undefined) {
    const events = assertValidEvents(params.events);
    data.events = JSON.stringify(events);
  }
  if (params.description !== undefined) {
    data.description =
      typeof params.description === 'string' && params.description.trim()
        ? params.description.trim().slice(0, 500)
        : null;
  }
  if (Object.keys(data).length === 0) {
    // Nothing to change — return current state (idempotent no-op).
    return serializeEndpoint(existing);
  }

  const updated = await db.webhookEndpoint.update({
    where: { id: params.endpointId },
    data,
    select: ENDPOINT_SAFE_SELECT,
  });
  return serializeEndpoint(updated);
}

/** Pause an endpoint (manual or automatic). Deliveries stop while paused. */
export async function pauseWebhookEndpoint(endpointId: string, userId: string, reason?: string) {
  await getOwnedEndpointOrThrow(endpointId, userId);
  const updated = await db.webhookEndpoint.update({
    where: { id: endpointId },
    data: {
      status: 'paused',
      pausedReason:
        (typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : null) ??
        'Manually paused by owner',
    },
    select: ENDPOINT_SAFE_SELECT,
  });
  return serializeEndpoint(updated);
}

/** Resume a paused endpoint; the failure counter restarts from zero. */
export async function resumeWebhookEndpoint(endpointId: string, userId: string) {
  await getOwnedEndpointOrThrow(endpointId, userId);
  const updated = await db.webhookEndpoint.update({
    where: { id: endpointId },
    data: { status: 'active', pausedReason: null, consecutiveFailures: 0 },
    select: ENDPOINT_SAFE_SELECT,
  });
  return serializeEndpoint(updated);
}

export async function deleteWebhookEndpoint(endpointId: string, userId: string): Promise<void> {
  await getOwnedEndpointOrThrow(endpointId, userId);
  // Deliveries are child rows without a DB-level FK — remove them with
  // the endpoint so logs never outlive the endpoint.
  await db.webhookDelivery.deleteMany({ where: { endpointId } });
  await db.webhookEndpoint.delete({ where: { id: endpointId } });
}

// ===== PUBLISHING =====

function endpointSubscribesTo(eventsJson: string, eventType: string): boolean {
  try {
    const parsed = JSON.parse(eventsJson || '[]');
    return Array.isArray(parsed) && parsed.includes(eventType);
  } catch {
    return false;
  }
}

/**
 * Publish an event to every ACTIVE endpoint of the user that subscribes
 * to it. NEVER THROWS — event emission must never break the host
 * operation (the caller's DB write has already succeeded). Per-endpoint
 * failures are logged and skipped.
 *
 * Idempotency: eventId = `${eventType}:${payload.id ?? uuid}`; a
 * duplicate (endpointId, eventId) insert is caught and skipped
 * (at-least-once semantics — receivers dedupe on eventId).
 * Ordering: per-endpoint `sequence` = max+1 (best-effort monotonic;
 * races may produce gaps, never regressions — recipients use it for
 * ordering/duplicate detection, not as a gapless counter).
 */
export async function publishEvent(params: {
  userId: string;
  orgId?: string | null;
  eventType: WebhookEventType;
  payload: Record<string, unknown>;
}): Promise<void> {
  const { userId, eventType, payload } = params;
  try {
    if (!isWebhookEventType(eventType)) {
      console.warn(`[webhooks] publishEvent ignored unknown event type: ${eventType}`);
      return;
    }

    const sourceId =
      typeof payload.id === 'string' && payload.id ? payload.id : crypto.randomUUID();
    const eventId = `${eventType}:${sourceId}`;
    const payloadJson = JSON.stringify(payload);

    // Active endpoints of this user; subscription filtered in JS (events
    // is a JSON string column). The SQL pre-filter narrows with a quoted
    // contains match before the authoritative JS check.
    const endpoints = await db.webhookEndpoint.findMany({
      where: {
        userId,
        status: 'active',
        events: { contains: `"${eventType}"` },
      },
      select: { id: true, events: true },
    });

    for (const endpoint of endpoints) {
      if (!endpointSubscribesTo(endpoint.events, eventType)) continue;
      try {
        // Per-endpoint monotonic sequence (tolerate races: two concurrent
        // publishes may read the same max — gaps are acceptable, and the
        // (endpointId, eventId) unique constraint is the real guard).
        const last = await db.webhookDelivery.findFirst({
          where: { endpointId: endpoint.id },
          orderBy: { sequence: 'desc' },
          select: { sequence: true },
        });
        const sequence = (last?.sequence ?? 0) + 1;

        await db.webhookDelivery.create({
          data: {
            endpointId: endpoint.id,
            eventId,
            eventType,
            payload: payloadJson,
            sequence,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: new Date(),
          },
        });
      } catch (error) {
        // Duplicate (endpointId, eventId) → already queued (idempotent
        // publish). Anything else is logged and skipped, never thrown.
        console.warn(
          `[webhooks] publishEvent skipped delivery to endpoint ${endpoint.id} (event ${eventId}):`,
          error instanceof Error ? error.message : String(error)
        );
      }
    }
  } catch (error) {
    // NEVER propagate — the host operation must not fail.
    console.error('[webhooks] publishEvent failed (suppressed):', error);
  }
}

// ===== DELIVERY PROCESSING =====

/** Exponential backoff in seconds: 30s * 2^(attempts-1), capped at 1h. */
export function computeBackoffSeconds(attempts: number): number {
  if (attempts < 1) return BACKOFF_BASE_SECONDS;
  const raw = BACKOFF_BASE_SECONDS * Math.pow(2, attempts - 1);
  return Math.min(raw, BACKOFF_MAX_SECONDS);
}

function boundText(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

export interface ProcessDueDeliveriesParams {
  /** Clock override (tests). Defaults to now. */
  now?: Date;
  /**
   * REQUIRED — the fetch implementation to use for deliveries.
   * There is deliberately NO default: this service never performs
   * network I/O on its own. Tests inject fakes; the replay route
   * passes the platform `fetch` explicitly.
   */
  fetchImpl: FetchImpl;
  /** Bounded batch size (default 50). */
  limit?: number;
}

export interface ProcessDueDeliveriesResult {
  processed: number;
  delivered: number;
  failed: number;
  dead: number;
  skipped: number;
}

/**
 * Deliver every due pending/failed webhook (bounded batch). Each
 * delivery is signed and POSTed with a 10s timeout; failures back off
 * exponentially, die after MAX_ATTEMPTS, and auto-pause the endpoint
 * after AUTO_PAUSE_FAILURES consecutive failures. Per-delivery errors
 * are caught — one bad endpoint never blocks the batch.
 */
export async function processDueDeliveries(
  params: ProcessDueDeliveriesParams
): Promise<ProcessDueDeliveriesResult> {
  const now = params.now ?? new Date();
  const limit = Math.min(Math.max(1, params.limit ?? DEFAULT_BATCH_LIMIT), DEFAULT_BATCH_LIMIT);

  if (typeof params.fetchImpl !== 'function') {
    throw new WebhookServiceError(
      500,
      'FETCH_IMPL_REQUIRED',
      'processDueDeliveries requires an injected fetchImpl — this service never performs implicit network I/O.'
    );
  }

  const due = await db.webhookDelivery.findMany({
    where: {
      status: { in: ['pending', 'failed'] },
      OR: [{ nextAttemptAt: { lte: now } }, { nextAttemptAt: null }],
    },
    orderBy: [{ createdAt: 'asc' }],
    take: limit,
  });

  const result: ProcessDueDeliveriesResult = {
    processed: 0,
    delivered: 0,
    failed: 0,
    dead: 0,
    skipped: 0,
  };

  for (const delivery of due) {
    result.processed += 1;
    try {
      const endpoint = await db.webhookEndpoint.findFirst({
        where: { id: delivery.endpointId },
        select: { id: true, status: true, secretEncrypted: true, url: true, consecutiveFailures: true },
      });

      // Paused or deleted endpoint: leave the delivery pending so a
      // future resume/repair can still deliver it.
      if (!endpoint || endpoint.status !== 'active') {
        result.skipped += 1;
        continue;
      }

      let secret: string;
      try {
        secret = decryptCredential(endpoint.secretEncrypted);
      } catch {
        // Undecryptable secret (key rotation) — kill the delivery so it
        // stops retrying forever; the owner must rotate the secret.
        await db.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: 'dead',
            attempts: delivery.attempts + 1,
            lastAttemptAt: now,
            lastError: boundText('Endpoint secret could not be decrypted — rotate the secret', LAST_ERROR_MAX_CHARS),
          },
        });
        result.dead += 1;
        continue;
      }

      const timestamp = Math.floor(now.getTime() / 1000);
      const signature = computeWebhookSignature(secret, delivery.eventId, timestamp, delivery.payload);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
      let response: Response;
      let responseText: string | null = null;
      let failureReason: string | null = null;
      let statusCode: number | null = null;
      try {
        response = await params.fetchImpl(endpoint.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'AcquisitionOS-Webhooks/1.0',
            'X-AQOS-Signature': signature,
            'X-AQOS-Timestamp': String(timestamp),
            'X-AQOS-Event': delivery.eventId,
            'X-AQOS-Delivery-Id': delivery.id,
            'X-AQOS-Event-Version': String(WEBHOOK_EVENT_VERSION),
          },
          body: delivery.payload,
          signal: controller.signal,
        });
        statusCode = response.status;
        if (!response.ok) {
          failureReason = `HTTP ${response.status}`;
          try {
            responseText = await response.text();
          } catch {
            responseText = null;
          }
        }
      } catch (error) {
        failureReason = error instanceof Error ? error.message : String(error);
      } finally {
        clearTimeout(timeout);
      }

      if (failureReason === null) {
        // 2xx → delivered.
        await db.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: 'delivered',
            deliveredAt: now,
            lastAttemptAt: now,
            lastStatusCode: statusCode,
            lastError: null,
            responseSnippet: null,
          },
        });
        await db.webhookEndpoint.update({
          where: { id: endpoint.id },
          data: { lastSuccessAt: now, consecutiveFailures: 0 },
        });
        result.delivered += 1;
      } else {
        // Failure → retry with backoff, or dead after MAX_ATTEMPTS.
        const attempts = delivery.attempts + 1;
        const isDead = attempts >= MAX_ATTEMPTS;
        const nextAttemptAt = new Date(
          now.getTime() + computeBackoffSeconds(attempts) * 1000
        );

        await db.webhookDelivery.update({
          where: { id: delivery.id },
          data: {
            status: isDead ? 'dead' : 'failed',
            attempts,
            lastAttemptAt: now,
            lastStatusCode: statusCode,
            lastError: boundText(failureReason, LAST_ERROR_MAX_CHARS),
            responseSnippet: boundText(responseText, RESPONSE_SNIPPET_MAX_CHARS),
            nextAttemptAt,
          },
        });

        const consecutiveFailures = endpoint.consecutiveFailures + 1;
        const shouldAutoPause = consecutiveFailures >= AUTO_PAUSE_FAILURES;
        await db.webhookEndpoint.update({
          where: { id: endpoint.id },
          data: {
            lastFailureAt: now,
            consecutiveFailures,
            ...(shouldAutoPause
              ? {
                  status: 'paused',
                  pausedReason: `Auto-paused after ${consecutiveFailures} consecutive failed deliveries`,
                }
              : {}),
          },
        });

        if (isDead) result.dead += 1;
        else result.failed += 1;
      }
    } catch (error) {
      // One bad delivery must never block the batch.
      console.error('[webhooks] delivery processing error (suppressed):', error);
      result.skipped += 1;
    }
  }

  return result;
}

// ===== REPLAY / RECOVERY =====

/**
 * Replay a single delivery: reset to pending with attempts 0 so it is
 * picked up by the next processDueDeliveries run. Ownership is checked
 * through the endpoint (user must own it).
 */
export async function replayDelivery(deliveryId: string, userId: string): Promise<void> {
  const delivery = await db.webhookDelivery.findFirst({
    where: { id: deliveryId },
    select: { id: true, endpointId: true },
  });
  if (!delivery) {
    throw new WebhookServiceError(404, 'NOT_FOUND', 'Delivery not found.');
  }
  const endpoint = await db.webhookEndpoint.findFirst({
    where: { id: delivery.endpointId, userId },
    select: { id: true },
  });
  if (!endpoint) {
    throw new WebhookServiceError(404, 'NOT_FOUND', 'Delivery not found.');
  }
  await db.webhookDelivery.update({
    where: { id: delivery.id },
    data: { status: 'pending', attempts: 0, nextAttemptAt: new Date(), deliveredAt: null },
  });
}

/** Replay every dead delivery for an endpoint the user owns. */
export async function replayAllDead(endpointId: string, userId: string): Promise<number> {
  await getOwnedEndpointOrThrow(endpointId, userId);
  const updated = await db.webhookDelivery.updateMany({
    where: { endpointId, status: 'dead' },
    data: { status: 'pending', attempts: 0, nextAttemptAt: new Date(), deliveredAt: null },
  });
  return updated.count;
}

// ===== DELIVERY LOG =====

export async function getWebhookDeliveryLog(
  endpointId: string,
  userId: string,
  pagination?: { limit?: number; offset?: number }
): Promise<{
  deliveries: Array<{
    id: string;
    eventId: string;
    eventType: string;
    sequence: number;
    status: string;
    attempts: number;
    nextAttemptAt: string | null;
    lastAttemptAt: string | null;
    lastStatusCode: number | null;
    lastError: string | null;
    responseSnippet: string | null;
    createdAt: string;
    deliveredAt: string | null;
  }>;
  total: number;
  limit: number;
  offset: number;
}> {
  await getOwnedEndpointOrThrow(endpointId, userId);
  const limit = Math.min(Math.max(1, pagination?.limit ?? 20), LOG_MAX_LIMIT);
  const offset = Math.max(0, pagination?.offset ?? 0);

  const where = { endpointId };
  const [rows, total] = await Promise.all([
    db.webhookDelivery.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: offset,
      take: limit,
    }),
    db.webhookDelivery.count({ where }),
  ]);

  return {
    deliveries: rows.map((d) => ({
      id: d.id,
      eventId: d.eventId,
      eventType: d.eventType,
      sequence: d.sequence,
      status: d.status,
      attempts: d.attempts,
      nextAttemptAt: d.nextAttemptAt?.toISOString() ?? null,
      lastAttemptAt: d.lastAttemptAt?.toISOString() ?? null,
      lastStatusCode: d.lastStatusCode,
      lastError: d.lastError,
      responseSnippet: d.responseSnippet,
      createdAt: d.createdAt.toISOString(),
      deliveredAt: d.deliveredAt?.toISOString() ?? null,
    })),
    total,
    limit,
    offset,
  };
}
