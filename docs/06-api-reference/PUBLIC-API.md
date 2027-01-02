# AcquisitionOS Public API — /api/v1 Reference (NEW-07)

**Status:** Implemented foundation — API key authentication, scopes, rate limits, uniform error contract, idempotency (opt-in), signed outbound webhooks with retry/delivery tracking and event versioning. This document is the binding public contract; code evidence lives in `src/lib/api-v1/*`, `src/app/api/v1/**`, `src/lib/api-key-service.ts` and `src/lib/webhooks/*`.

Related: [API-ROUTES.md](./API-ROUTES.md) covers the internal, session-authenticated routes. This file covers ONLY the public, API-key-authenticated surface.

---

## 1. Versioning policy

| Rule | Policy |
|---|---|
| Versioning scheme | URI path major version: `/api/v1/*` |
| Response header | Every response carries `X-API-Version: 1` |
| Non-breaking changes (allowed within v1) | New endpoints; new **optional** request parameters; new **optional** response fields; new webhook event types; new error codes |
| Breaking changes (NOT allowed within v1) | Removing/renaming/retyping fields; changing status-code semantics; changing auth or signature scheme |
| New major version | Ships as `/api/v2` alongside v1. v1 keeps serving until its documented sunset |
| Deprecation notice | Deprecated v1 surfaces respond with a `Deprecation: true` header and a `Sunset: <HTTP-date>` header at least 90 days before removal |
| Webhook payload version | `X-AQOS-Event-Version: 1` header on every delivery (see §7). Bumped only on breaking payload changes |

The current version constant is exported as `API_VERSION` from `src/lib/api-v1/middleware.ts` and `WEBHOOK_EVENT_VERSION` from `src/lib/webhooks/outbound-webhook-service.ts`.

## 2. Authentication

- `Authorization: Bearer <api-key>` — keys are prefixed `aq_live_…` (live) or `aq_test_…` (test).
- Keys are created/rotated/revoked in the dashboard **API Keys** panel (`src/components/dashboard/api-keys-panel.tsx`, routes `src/app/api/api-keys/**`).
- Verification (`verifyApiKey`) enforces: valid format, active status, not revoked, not expired, the caller remains a member of the key's workspace, the key's scopes satisfy the endpoint scope, and the key's durable hourly usage limit.
- Keys are tenant-bound: a key belongs to one user and (optionally) one workspace. **Every v1 query is scoped from the verified key context** (`userId` / `orgId`) — this is the tenant boundary; there is no way to read another tenant's data through v1.

## 3. Scopes

Scopes are the existing `API_KEY_SCOPES` catalog (single source of truth: `src/lib/api-key-service.ts`):

`leads.read`, `leads.write`, `workflows.read`, `workflows.write`, `ai.read`, `ai.write`, `billing.read`, `analytics.read`, `competitors.read`, `competitors.write`, `messages.read`, `messages.write`, `admin`, `custom`

Plan gating (enforced at key creation, `PLAN_ALLOWED_SCOPES`):

| Plan | Allowed scopes |
|---|---|
| Free | `leads.read`, `leads.write`, `analytics.read` |
| Pro | all standard scopes except `admin` |
| Elite | all scopes including `admin` |

Route → required scope mapping (`src/lib/api-v1/scope-map.ts`):

| Method + path | Required scope |
|---|---|
| `GET /api/v1/leads` | `leads.read` |
| `POST /api/v1/leads` | `leads.write` |
| `GET /api/v1/leads/:id` | `leads.read` |
| `GET /api/v1/leads/:id/activities` | `leads.read` |
| `GET /api/v1/meetings`, `GET /api/v1/meetings/:id` | `leads.read` |
| `GET /api/v1/deals`, `GET /api/v1/deals/:id` | `leads.read` |
| `GET /api/v1/workspace` | `leads.read` |
| `POST /api/mcp` | `leads.read` |

Missing scope → `403 INSUFFICIENT_SCOPE`. All other v1 mutations are not yet exposed; mutations stay on the session-authenticated app.

## 4. Rate limiting

Two layers (both enforced):

1. **Durable, DB-backed** — hourly usage counted in `ApiKeyUsage` inside `verifyApiKey`; the limit is the key's `rateLimitPerHour` (set at creation from plan defaults). Trip → `429 RATE_LIMIT_EXCEEDED` with `Retry-After: 3600`.
2. **In-memory sliding window** (single-instance fast path) → `429 RATE_LIMIT_EXCEEDED` with a precise `Retry-After` (seconds until the oldest in-window request expires).

Both 429 responses use the standard error contract (§6). Usage recording is fault-tolerant: it never fails the request.

## 5. Idempotency

`POST /api/v1/leads` accepts an optional `Idempotency-Key` header:

- Format: 8–128 printable ASCII characters, no whitespace. Invalid format → `400 IDEMPOTENCY_KEY_INVALID`.
- Same key + same method/path/body → the cached response is replayed with `X-Idempotent-Replay: true`; the handler does NOT execute again (no duplicate lead).
- Same key + different body or path → `400 IDEMPOTENCY_KEY_REUSED`.
- Replay storage: **two layers** — an in-process cache (fast path; 24h TTL, 1000 entries) backed by the durable `ApiRequestIdempotency` table (`id, apiKeyId, idempotencyKey, requestHash, endpoint, statusCode, responseBody, createdAt`, unique on `(apiKeyId, idempotencyKey)`; additive migration `20270102070000_api_request_idempotency`). Replays therefore survive server restarts and span replicas. 5xx responses are never recorded, so a key may be retried after a server error.
- **Degradation & concurrency:** if the durable store is unreachable, replay degrades to the in-process cache (fail-open, same policy as usage recording — never a 500). Concurrent retried POSTs are disambiguated by the unique `(apiKeyId, idempotencyKey)` index: the insert loser re-reads the winner's stored response and replays it instead of double-executing.

## 6. Error contract

Every error is `{ "error": { "code": string, "message": string, "requestId": string, "details"?: object } }`. Every response (success and error) carries `X-Request-Id` and `X-API-Version`.

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed parameter / body (details names the field) |
| 400 | `IDEMPOTENCY_KEY_INVALID` | Malformed `Idempotency-Key` header |
| 400 | `IDEMPOTENCY_KEY_REUSED` | Same key reused with a different request |
| 401 | `AUTHENTICATION_REQUIRED` | Missing/malformed Authorization header |
| 401 | `INVALID_API_KEY` | Invalid, revoked, expired or disabled key |
| 403 | `INSUFFICIENT_SCOPE` | Key lacks the required scope |
| 403 | `LEAD_LIMIT_EXCEEDED` | Monthly plan lead quota reached |
| 404 | `NOT_FOUND` | Resource does not exist in the key's tenant scope |
| 429 | `RATE_LIMIT_EXCEEDED` | Hourly limit exceeded (see §4) |
| 500 | `INTERNAL_ERROR` | Unexpected server error (request id in body for support) |

Pagination: list endpoints use `limit` (1–100, default 20) + `offset` (default 0) and return `{ "data": [...], "pagination": { "total", "limit", "offset", "hasMore" } }`.

## 7. Webhooks (outbound events)

Registration and management (session-authenticated dashboard, `src/app/api/webhooks/endpoints/**`): `GET/POST /api/webhooks/endpoints`, `GET/PATCH/DELETE /api/webhooks/endpoints/:id`, `POST /api/webhooks/endpoints/:id/rotate-secret`, `POST /api/webhooks/endpoints/:id/replay`.

- **URL policy:** `https://` only (plaintext http rejected).
- **Secrets:** 64-hex random, stored AES-256-GCM encrypted; plaintext shown exactly once at registration/rotation.
- **Signature:** `X-AQOS-Signature: hex(HMAC-SHA256(secret, `${eventId}.${timestamp}.${payload}`)))`, plus `X-AQOS-Timestamp` (unix seconds), `X-AQOS-Event` (eventId), `X-AQOS-Delivery-Id`, `X-AQOS-Event-Version`. Verify with constant-time comparison; reject timestamps outside your replay tolerance.
- **Event versioning:** every delivery carries `X-AQOS-Event-Version: 1`. Within a version, payload changes are additive-only (new optional fields); a breaking payload change bumps the header and is announced. The version header is NOT part of the signed material — existing receivers keep verifying.
- **Delivery semantics:** at-least-once — dedupe on `eventId` (`${eventType}:${sourceId}`); per-endpoint best-effort monotonic `sequence`.
- **Retry:** exponential backoff 30s × 2^(attempts−1), capped at 1h, max 6 attempts → status `dead`. Endpoints with 10 consecutive failures are auto-paused with a reason.
- **Delivery tracking:** every attempt records status, HTTP status code, error and response snippet (bounded); logs are listable per endpoint (`getWebhookDeliveryLog`).
- **Replay:** dead deliveries can be replayed via the replay endpoint; replay fetch is explicitly injected (the service never performs implicit network I/O).
- **Event catalog (v1 payloads documented in `src/lib/webhooks/event-emitters.ts`):** `lead.created`, `lead.stage_changed`, `deal.won`, `deal.lost`.

## 8. Audit and tenant isolation

- API key lifecycle (create/rotate/revoke/expire) is audit-logged (`tests/unit/api-key-lifecycle-audit.test.ts`).
- Every request records a usage row (endpoint, method, status, latency) — usage analytics are per-key and per-user.
- Tenant isolation: all v1 data queries are derived from the verified key context (`ApiKeyContext.userId/orgId`); cross-tenant references resolve to `NOT_FOUND`. See `tests/unit/api-v1-leads.test.ts` for the enforced behavior.

## 9. Documentation surfaces

- This file is the public contract.
- `src/app/api-docs` documents the internal REST surface.
- No SDK is shipped; SDKs remain roadmap work per `docs/product/MASTER-REQUIREMENTS.md` §"API/RevOps integrator".
