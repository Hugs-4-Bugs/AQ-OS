// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Atomic Audit (Transactional Audit Integrity)
// Mandate 4.3 — W1-C
//
// PURPOSE
//   Where an audit event is mandatory, the business mutation and the
//   audit event MUST commit together atomically inside ONE Prisma
//   $transaction:
//     • Audit write fails  → business mutation is rolled back.
//     • Business mutation fails → NO success audit row is written.
//     • Both succeed → both rows commit together.
//
//   This is the OPPOSITE of the existing fire-and-forget helpers
//   (recordAuditEvent / logAuthEvent / logBillingEvent / logApiKeyEvent),
//   which deliberately swallow audit errors so the mutation survives.
//   Those remain correct for OPTIONAL/observability audit trails.
//   Use withAtomicAudit() ONLY where the audit event is MANDATORY
//   (security-sensitive mutations):
//     – role changes (RBAC)
//     – provider-credential changes
//     – billing changes (refunds, plan downgrades)
//     – API-key operations (create / revoke / rotate / delete)
//     – workspace ownership transfer (when that route exists)
//
// PUBLIC API (stable — other routes may import, incl. W1-D's
// invitation + lead-export routes):
//
//   withAtomicAudit(mutation, auditEvent)
//     mutation:   (tx: Prisma.TransactionClient) => Promise<T>
//                 — the business mutation, executed on the tx client.
//     auditEvent: AtomicAuditEvent | ((result: T) => AtomicAuditEvent)
//                 — the MANDATORY audit event; may read the mutation
//                   result (e.g. to record the new key id).
//     returns:    Promise<{ result: T; auditLogId: string }>
//     throws:     the underlying error on ANY failure (mutation or
//                 audit) — the transaction is rolled back and NOTHING
//                 commits. Callers convert this into their normal
//                 error responses.
//
//   appendAuditEventInTx(tx, auditEvent)
//     Audit-only helper for composing an audit row inside a tx you
//     already control. Returns the created AuditLog id.
//
// SCHEMA NOTE (forward compatibility)
//   The current AuditLog model only has: userId, action, details,
//   ipAddress, userAgent, resource, resourceId, metadata, createdAt.
//   Extended security context (severity, outcome, before/after state,
//   workspace/org, requestId, confirmation flag) is preserved INSIDE
//   the `metadata` JSON column under a `__audit` envelope so nothing
//   is lost. When the coordinator lands the extended AuditLog columns
//   (sequence/previousHash/eventHash/severity/outcome/beforeState/
//   afterState/securityEventType/confirmed/requestId), buildAuditCreateData()
//   below is the single place to lift those fields onto real columns —
//   callers will not need to change.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import type { Prisma } from '@prisma/client';

// ─── Types ───────────────────────────────────────────────────────────

export type AtomicAuditSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type AtomicAuditOutcome = 'success' | 'denied' | 'failed' | 'confirmed';

/**
 * A MANDATORY audit event. Written in the SAME transaction as the
 * business mutation — failure aborts both.
 *
 * NEVER place secret material (API keys, passwords, encrypted
 * credentials) in details/beforeState/afterState. Redaction is applied
 * defensively, but callers must not rely on it.
 */
export interface AtomicAuditEvent {
  /** Acting user id (the actor). */
  actorId: string;
  /** Stable action name, e.g. 'rbac_assign_role', 'api_key_revoked'. */
  action: string;
  /** Affected resource type, e.g. 'user', 'api_key', 'ai_provider'. */
  resource?: string;
  /** Id of the affected resource. */
  resourceId?: string;
  /** Free-form context. Objects are JSON-serialized (redacted). */
  details?: Record<string, unknown> | string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  /** Workspace/organization the mutation belongs to (when applicable). */
  workspaceId?: string | null;
  /** Request correlation id. */
  requestId?: string | null;
  severity?: AtomicAuditSeverity;
  /** Defaults to 'success' — this helper is for committed mutations. */
  outcome?: AtomicAuditOutcome;
  /** Redacted before-state of the mutated record. */
  beforeState?: Record<string, unknown> | null;
  /** Redacted after-state of the mutated record. */
  afterState?: Record<string, unknown> | null;
  /** True when the mutation required (and passed) sensitive-action confirmation. */
  confirmed?: boolean | null;
  /** Extra JSON metadata merged into the AuditLog.metadata column. */
  metadata?: Record<string, unknown> | null;
}

export interface AtomicAuditResult<T> {
  result: T;
  auditLogId: string;
}

// ─── Secret redaction (defensive) ───────────────────────────────────

const SECRET_KEY_PATTERN = /(password|passphrase|secret|token|apikey|api_key|credential|encryptedcredential|authorization|cookie|sessionid)/i;
const SECRET_VALUE_PATTERN = /(sk_live_|sk_test_|whsec_|ghp_|github_pat_|Bearer\s+)[a-zA-Z0-9._-]{8,}/g;

function redactString(value: string): string {
  return value.replace(SECRET_VALUE_PATTERN, '[REDACTED]').slice(0, 4000);
}

function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactUnknown(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : redactUnknown(val, depth + 1);
    }
    return out;
  }
  return String(value);
}

function serialize(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return redactString(value) || null;
  try {
    return JSON.stringify(redactUnknown(value)) || null;
  } catch {
    return null;
  }
}

// ─── Audit row construction ──────────────────────────────────────────

/**
 * Build the auditLog.create({ data }) payload for an AtomicAuditEvent
 * using ONLY columns that exist on the current AuditLog model.
 * Extended context is preserved in the metadata JSON envelope.
 */
export function buildAuditCreateData(event: AtomicAuditEvent): Prisma.AuditLogUncheckedCreateInput {
  const auditEnvelope: Record<string, unknown> = {};
  if (event.severity != null) auditEnvelope.severity = event.severity;
  if (event.outcome != null) auditEnvelope.outcome = event.outcome ?? 'success';
  if (event.beforeState != null) auditEnvelope.beforeState = redactUnknown(event.beforeState);
  if (event.afterState != null) auditEnvelope.afterState = redactUnknown(event.afterState);
  if (event.confirmed != null) auditEnvelope.confirmed = event.confirmed;
  if (event.workspaceId != null) auditEnvelope.workspaceId = event.workspaceId;
  if (event.requestId != null) auditEnvelope.requestId = event.requestId;
  auditEnvelope.atomic = true; // marks rows written transactionally (Mandate 4.3)

  const metadata: Record<string, unknown> = { ...(event.metadata ?? {}), __audit: auditEnvelope };

  return {
    userId: event.actorId,
    action: event.action,
    details: serialize(event.details),
    ipAddress: event.ipAddress ?? null,
    userAgent: event.userAgent ?? null,
    resource: event.resource ?? null,
    resourceId: event.resourceId ?? null,
    metadata: JSON.stringify(metadata),
  };
}

/**
 * Write ONE audit row on an existing transaction client.
 * Throws on failure — the caller's transaction rolls back.
 */
export async function appendAuditEventInTx(
  tx: Prisma.TransactionClient,
  event: AtomicAuditEvent
): Promise<string> {
  const created = await tx.auditLog.create({ data: buildAuditCreateData(event) });
  return created.id;
}

// ─── The atomic wrapper ──────────────────────────────────────────────

/**
 * Execute a business mutation and its MANDATORY audit event inside a
 * single Prisma interactive transaction.
 *
 * Guarantees:
 *   1. Audit write fails  → mutation rolled back (error rethrown).
 *   2. Mutation fails     → audit never written, no misleading
 *                           success audit row survives (error rethrown).
 *   3. Success            → mutation + audit commit together.
 *
 * NOTE: keep non-critical side effects (notifications, emails, cache
 * invalidation) OUTSIDE the returned transaction — run them after this
 * call resolves, with their own .catch(() => {}) guards.
 */
export async function withAtomicAudit<T>(
  mutation: (tx: Prisma.TransactionClient) => Promise<T>,
  auditEvent: AtomicAuditEvent | ((result: T) => AtomicAuditEvent)
): Promise<AtomicAuditResult<T>> {
  return db.$transaction(async (tx) => {
    // 1. Business mutation FIRST — if it throws, no audit row is written.
    const result = await mutation(tx);

    // 2. Mandatory audit event — written on the SAME tx client. If it
    //    throws, Prisma rolls the whole transaction (incl. mutation) back.
    const event = typeof auditEvent === 'function' ? auditEvent(result) : auditEvent;
    const auditLogId = await appendAuditEventInTx(tx, event);

    return { result, auditLogId };
  });
}
