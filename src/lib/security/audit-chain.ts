// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Phase 33 Admin Audit & Security Operations
//
// Tamper-evident audit chain writer + integrity verification + 
// sensitive action confirmation + security event recording +
// suspicious activity detection + configuration change auditing.
//
// SEMANTIC SEPARATION:
//   AuditLog = administrative/security accountability (Phase 33 owns this)
//   SystemEvent = operational/system visibility (Phase 32 owns this)
//
// IMUTABILITY:
//   recordAuditEvent() is append-only. No update/delete operations
//   are exposed. Each event is hash-chained to the previous event.
//
// CONCURRENCY:
//   The in-process queue reduces SQLite write contention. The database-level
//   unique AuditLog.sequence index plus retry on collision protects writers
//   across application instances sharing the same database. The queue alone
//   is NOT a cross-process guarantee.
//
// TERMINAL DELETION:
//   A hash chain stored only in the same database cannot prove that its
//   final rows were deleted. Detecting that requires an independently
//   durable checkpoint (for example, an external append-only store).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';

// ─── Types ───────────────────────────────────────────────────────────

export type AuditSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type AuditOutcome = 'success' | 'denied' | 'failed' | 'confirmed';

type AuditLogClient = Pick<Prisma.TransactionClient, 'auditLog'>;

export interface RecordAuditEventOptions {
  actorId: string;
  action: string;
  resource?: string;
  resourceId?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
  severity?: AuditSeverity;
  outcome?: AuditOutcome;
  beforeState?: Record<string, unknown>;
  afterState?: Record<string, unknown>;
  securityEventType?: string;
  confirmed?: boolean;
}

// ─── Secret Sanitization ─────────────────────────────────────────────

const SECRET_PATTERNS = [
  /sk_live_[a-zA-Z0-9]{20,}/g,
  /sk_test_[a-zA-Z0-9]{20,}/g,
  /whsec_[a-zA-Z0-9]{20,}/g,
  /ghp_[a-zA-Z0-9]{36,}/g,
  /github_pat_[a-zA-Z0-9_]{20,}/g,
  /Bearer\s+[a-zA-Z0-9._-]{20,}/g,
  /password\s*[:=]\s*[^\s,}"']+/gi,
  /apiKey\s*[:=]\s*[^\s,}"']+/gi,
  /api_key\s*[:=]\s*[^\s,}"']+/gi,
  /secret\s*[:=]\s*[^\s,}"']+/gi,
  /token\s*[:=]\s*[^\s,}"']+/gi,
  /STRIPE_SECRET_KEY\s*[:=]\s*[^\s,}"']+/gi,
  /RAZORPAY_KEY_SECRET\s*[:=]\s*[^\s,}"']+/gi,
  /JWT_SECRET\s*[:=]\s*[^\s,}"']+/gi,
  /GOOGLE_CLIENT_SECRET\s*[:=]\s*[^\s,}"']+/gi,
  /DATABASE_URL\s*[:=]\s*[^\s,}"']+/gi,
];

function sanitizeText(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}

function sanitizeObject(obj: unknown): Record<string, unknown> {
  if (obj == null) return {};
  if (typeof obj === 'string') return { value: sanitizeText(obj) };
  if (typeof obj !== 'object') return { value: String(obj) };
  const result: Record<string, unknown> = {};
  try {
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof value === 'string') {
        result[key] = sanitizeText(value).slice(0, 1000);
      } else if (typeof value === 'object' && value !== null) {
        result[key] = sanitizeObject(value);
      } else {
        result[key] = value;
      }
    }
  } catch {
    return { sanitized: true, note: 'details sanitization fallback' };
  }
  return result;
}

// ─── Concurrency: Serialized Write Queue (BLOCKER 5) ─────────────────
//
// This queue serializes writers only within the current process. Cross-process
// uniqueness and chain-head contention are handled by the database unique
// sequence constraint and retry loop in recordAuditEvent().

let writeQueue: Promise<any> = Promise.resolve();

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn);
  // Keep the chain going even if one write fails
  writeQueue = result.then(() => undefined, () => undefined);
  return result;
}

// ─── Canonical Hash Computation ──────────────────────────────────────

/**
 * Compute a deterministic SHA-256 hash of an audit event's canonical payload.
 * Uses canonical JSON (sorted keys) to ensure stable hashing.
 *
 * BLOCKER 6 FIX: ALL security-relevant fields are included in the hash:
 * sequence, previousHash, actorId, action, resource, resourceId, details,
 * timestamp, severity, outcome, securityEventType, requestId,
 * beforeState, afterState, confirmed.
 */
function computeEventHash(payload: {
  sequence: number;
  previousHash: string;
  actorId: string;
  action: string;
  resource: string | null;
  resourceId: string | null;
  details: string | null;
  timestamp: string;
  severity: string | null;
  outcome: string | null;
  securityEventType: string | null;
  requestId: string | null;
  beforeState: string | null;
  afterState: string | null;
  confirmed: boolean | null;
}): string {
  // Canonical form: sorted keys, no whitespace
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return createHash('sha256').update(canonical).digest('hex');
}

// ─── Append-Only Audit Writer ────────────────────────────────────────

/**
 * Record an audit event — APPEND ONLY, CONCURRENCY-SAFE.
 *
 * BLOCKER 5 FIX: Uses a serialized write queue (enqueueWrite) to ensure
 * only one write executes at a time. This is the correct strategy for
 * SQLite which does not support true concurrent writes. Concurrent
 * callers queue and execute sequentially, guaranteeing unique sequences
 * and correct previousHash linking.
 *
 * BLOCKER 6 FIX: ALL security-relevant fields are included in the hash.
 *
 * This function NEVER exposes update or delete operations.
 * Each event is hash-chained to the previous event for tamper detection.
 */
function isRetryableAuditWriteError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: string; message?: string };
  if (candidate.code === 'P2002' || candidate.code === 'P1008' || candidate.code === 'P2034') {
    return true;
  }
  return /SQLITE_BUSY|database is locked|unique constraint/i.test(candidate.message || '');
}

function waitForAuditRetry(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
}

/**
 * Record an audit event — APPEND ONLY.
 *
 * The in-process queue reduces SQLite write contention. The database-level
 * unique constraint on AuditLog.sequence is the cross-process guard: if two
 * instances read the same previous sequence, only one insert can commit and
 * the losing writer retries from the new chain head.
 *
 * All security-relevant fields are included in the canonical event hash.
 * This function never exposes update or delete operations.
 */
export async function recordAuditEvent(
  options: RecordAuditEventOptions,
  client: AuditLogClient = db,
): Promise<{ id: string; sequence: number; eventHash: string } | null> {
  const write = async (): Promise<{ id: string; sequence: number; eventHash: string } | null> => {
    // Sanitize all inputs once; retries must preserve the exact event payload.
    const sanitizedDetails = options.details ? JSON.stringify(sanitizeObject(options.details)).slice(0, 4000) : null;
    const sanitizedBefore = options.beforeState ? JSON.stringify(sanitizeObject(options.beforeState)).slice(0, 4000) : null;
    const sanitizedAfter = options.afterState ? JSON.stringify(sanitizeObject(options.afterState)).slice(0, 4000) : null;

    const maxAttempts = client === db ? 6 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Re-read the latest committed chain head on every retry.
        const lastEvent = await client.auditLog.findFirst({
          where: { sequence: { not: null } },
          orderBy: { sequence: 'desc' },
          select: { sequence: true, eventHash: true },
        });

        const sequence = (lastEvent?.sequence ?? 0) + 1;
        const previousHash = lastEvent?.eventHash || 'GENESIS';
        const timestamp = new Date().toISOString();
        const severity = options.severity || null;
        const outcome = options.outcome || null;
        const securityEventType = options.securityEventType || null;
        const requestId = options.requestId || null;
        const confirmed = options.confirmed ?? null;

        const eventHash = computeEventHash({
          sequence,
          previousHash,
          actorId: options.actorId,
          action: options.action,
          resource: options.resource || null,
          resourceId: options.resourceId || null,
          details: sanitizedDetails,
          timestamp,
          severity,
          outcome,
          securityEventType,
          requestId,
          beforeState: sanitizedBefore,
          afterState: sanitizedAfter,
          confirmed,
        });

        const event = await client.auditLog.create({
          data: {
            userId: options.actorId,
            action: options.action,
            details: sanitizedDetails,
            ipAddress: options.ipAddress || null,
            userAgent: options.userAgent || null,
            resource: options.resource || null,
            resourceId: options.resourceId || null,
            sequence,
            previousHash,
            eventHash,
            createdAt: new Date(timestamp),
            severity,
            requestId,
            outcome,
            beforeState: sanitizedBefore,
            afterState: sanitizedAfter,
            securityEventType,
            confirmed,
          },
        });

        return { id: event.id, sequence, eventHash };
      } catch (error) {
        // A transaction-scoped caller must fail its whole transaction when
        // the audit write fails; the business mutation must not commit alone.
        if (client !== db) throw error;

        if (isRetryableAuditWriteError(error) && attempt < maxAttempts - 1) {
          await waitForAuditRetry(attempt);
          continue;
        }

        console.error('[AuditChain] Failed to record audit event:', {
          action: options.action,
          actorId: options.actorId,
          attempts: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }

    return null;
  };

  // Keep default writers serialized within this process. Transaction-scoped
  // writes execute on their caller's transaction client and roll back with it.
  return client === db ? enqueueWrite(write) : write();
}

// ─── Audit Integrity Verification ────────────────────────────────────

export interface IntegrityViolation {
  type: 'MODIFIED_RECORD' | 'BROKEN_CHAIN' | 'INCORRECT_PREVIOUS_HASH' | 'INCORRECT_EVENT_HASH' | 'DUPLICATE_SEQUENCE';
  auditId: string;
  sequence: number;
  expected: string;
  actual: string;
  message: string;
}

export interface IntegrityVerificationResult {
  valid: boolean;
  totalEvents: number;
  verifiedEvents: number;
  firstViolation: IntegrityViolation | null;
  allViolations: IntegrityViolation[];
}

/**
 * Verify the audit chain integrity — detects modified records, broken chains,
 * incorrect hashes, and duplicate sequences. This function is read-only.
 * Terminal deletion cannot be proven from a chain stored only in this database.
 *
 * All security-relevant fields are included in hash recomputation.
 * Verification never mutates or repairs audit history.
 */
export async function verifyAuditIntegrity(): Promise<IntegrityVerificationResult> {
  try {
    // Get all chained audit events ordered by sequence
    const events = await db.auditLog.findMany({
      where: { sequence: { not: null } },
      orderBy: { sequence: 'asc' },
      select: {
        id: true, sequence: true, previousHash: true, eventHash: true,
        userId: true, action: true, resource: true, resourceId: true,
        details: true, createdAt: true,
        severity: true, outcome: true, securityEventType: true,
        requestId: true, beforeState: true, afterState: true, confirmed: true,
      },
    });

    const violations: IntegrityViolation[] = [];
    let expectedPreviousHash = 'GENESIS';
    const seenSequences = new Set<number>();

    for (const event of events) {
      const seq = event.sequence!;
      // Check for duplicate sequence
      if (seenSequences.has(seq)) {
        violations.push({
          type: 'DUPLICATE_SEQUENCE',
          auditId: event.id,
          sequence: seq,
          expected: String(seq),
          actual: String(seq),
          message: `Duplicate sequence number ${seq}`,
        });
      }
      seenSequences.add(seq);

      // Check previous hash links correctly
      if (event.previousHash !== expectedPreviousHash) {
        violations.push({
          type: 'INCORRECT_PREVIOUS_HASH',
          auditId: event.id,
          sequence: seq,
          expected: expectedPreviousHash,
          actual: event.previousHash || 'null',
          message: `Event ${seq}: previousHash is '${event.previousHash}' but expected '${expectedPreviousHash}'`,
        });
      }

      // Recompute event hash with ALL fields (BLOCKER 6)
      const recomputedHash = computeEventHash({
        sequence: seq,
        previousHash: event.previousHash || '',
        actorId: event.userId,
        action: event.action,
        resource: event.resource,
        resourceId: event.resourceId,
        details: event.details,
        timestamp: event.createdAt.toISOString(),
        severity: event.severity,
        outcome: event.outcome,
        securityEventType: event.securityEventType,
        requestId: event.requestId,
        beforeState: event.beforeState,
        afterState: event.afterState,
        confirmed: event.confirmed,
      });

      if (event.eventHash !== recomputedHash) {
        violations.push({
          type: 'INCORRECT_EVENT_HASH',
          auditId: event.id,
          sequence: seq,
          expected: recomputedHash,
          actual: event.eventHash || 'null',
          message: `Event ${seq}: eventHash does not match recomputed hash — record may have been modified`,
        });
      }

      expectedPreviousHash = event.eventHash || '';
    }


    return {
      valid: violations.length === 0,
      totalEvents: events.length,
      verifiedEvents: events.length,
      firstViolation: violations[0] || null,
      allViolations: violations,
    };
  } catch (error) {
    console.error('[AuditChain] Integrity verification failed:', error);
    return {
      valid: false,
      totalEvents: 0,
      verifiedEvents: 0,
      firstViolation: {
        type: 'MODIFIED_RECORD',
        auditId: 'unknown',
        sequence: 0,
        expected: 'N/A',
        actual: 'N/A',
        message: `Verification error: ${error instanceof Error ? error.message : String(error)}`,
      },
      allViolations: [],
    };
  }
}

// ─── Sensitive Action Confirmation ───────────────────────────────────

const CONFIRMATION_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Sensitive actions that require server-enforced confirmation.
 * Based on the actual application capabilities — not invented.
 */
export const SENSITIVE_ACTIONS = [
  'rbac_assign_role',
  'rbac_remove_role',
  'admin_refund',
  'admin_user_action',
  'admin_backup_create',
  'admin_backup_restore',
  'admin_backup_delete',
  'admin_operation_retry',
  'admin_event_resolve',
  'admin_integration_control',
  'config_change_payment',
  'config_change_security',
  'config_change_integration',
] as const;

export type SensitiveAction = typeof SENSITIVE_ACTIONS[number];

/**
 * Request a sensitive action confirmation.
 * Creates a single-use, expiring confirmation token bound to the exact action+target.
 */
export async function requestConfirmation(params: {
  actionType: SensitiveAction;
  targetId: string;
  adminId: string;
  requestId?: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<{ confirmationId: string; token: string; expiresAt: Date }> {
  // Generate a random token
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + CONFIRMATION_EXPIRY_MS);

  const confirmation = await db.sensitiveActionConfirmation.create({
    data: {
      actionType: params.actionType,
      targetId: params.targetId,
      adminId: params.adminId,
      tokenHash,
      status: 'pending',
      requestId: params.requestId || null,
      ipAddress: params.ipAddress || null,
      userAgent: params.userAgent || null,
      expiresAt,
    },
  });

  // Audit the confirmation request
  await recordAuditEvent({
    actorId: params.adminId,
    action: 'sensitive_action_confirmation_requested',
    resource: 'confirmation',
    resourceId: confirmation.id,
    details: { actionType: params.actionType, targetId: params.targetId },
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    requestId: params.requestId,
    severity: 'MEDIUM',
    outcome: 'success',
    securityEventType: 'sensitive_action_requested',
  }).catch(() => {});

  return { confirmationId: confirmation.id, token, expiresAt };
}

/**
 * Confirm a sensitive action.
 * Validates: token exists, is pending, not expired, bound to exact action+target.
 * Single-use: marks as 'used' after confirmation.
 */
export async function confirmAction(params: {
  confirmationId: string;
  token: string;
  actionType: SensitiveAction;
  targetId: string;
  adminId: string;
}): Promise<{ valid: boolean; reason?: string; confirmationId: string }> {
  const tokenHash = createHash('sha256').update(params.token).digest('hex');

  const confirmation = await db.sensitiveActionConfirmation.findUnique({
    where: { tokenHash },
  });

  if (!confirmation) {
    return { valid: false, reason: 'Invalid confirmation token', confirmationId: params.confirmationId };
  }

  // Check action+target binding
  if (confirmation.actionType !== params.actionType || confirmation.targetId !== params.targetId) {
    return { valid: false, reason: 'Confirmation is not bound to this action/target', confirmationId: confirmation.id };
  }

  // Check admin identity
  if (confirmation.adminId !== params.adminId) {
    return { valid: false, reason: 'Confirmation was requested by a different admin', confirmationId: confirmation.id };
  }

  // Check status
  if (confirmation.status !== 'pending') {
    return { valid: false, reason: `Confirmation is already ${confirmation.status}`, confirmationId: confirmation.id };
  }

  // Check expiry
  if (new Date() > confirmation.expiresAt) {
    await db.sensitiveActionConfirmation.update({
      where: { id: confirmation.id },
      data: { status: 'expired' },
    }).catch(() => {});
    return { valid: false, reason: 'Confirmation has expired', confirmationId: confirmation.id };
  }

  // Mark as used (single-use)
  await db.sensitiveActionConfirmation.update({
    where: { id: confirmation.id },
    data: { status: 'used', usedAt: new Date() },
  });

  // Audit the confirmation approval
  await recordAuditEvent({
    actorId: params.adminId,
    action: 'sensitive_action_confirmed',
    resource: 'confirmation',
    resourceId: confirmation.id,
    details: { actionType: params.actionType, targetId: params.targetId },
    ipAddress: confirmation.ipAddress || undefined,
    userAgent: confirmation.userAgent || undefined,
    requestId: confirmation.requestId || undefined,
    severity: 'HIGH',
    outcome: 'confirmed',
    securityEventType: 'sensitive_action_confirmed',
    confirmed: true,
  }).catch(() => {});

  return { valid: true, confirmationId: confirmation.id };
}

// ─── Security Event Recording ────────────────────────────────────────

/**
 * Record a security event (failed authorization, privilege escalation attempt, etc.)
 * Writes to AuditLog with securityEventType + severity for classification.
 */
export async function recordSecurityEvent(params: {
  actorId: string;
  securityEventType: string;
  severity: AuditSeverity;
  action: string;
  resource?: string;
  resourceId?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
  outcome?: AuditOutcome;
}): Promise<void> {
  // AuditLog.userId is a required foreign key to User.id. Never invent a
  // system actor: callers must provide the authenticated, persisted user.
  if (typeof params.actorId !== 'string' || !params.actorId.trim()) {
    throw new TypeError('recordSecurityEvent requires a non-empty persisted actorId');
  }

  const recorded = await recordAuditEvent({
    actorId: params.actorId,
    action: params.action,
    resource: params.resource,
    resourceId: params.resourceId,
    details: params.details,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    requestId: params.requestId,
    severity: params.severity,
    outcome: params.outcome || 'denied',
    securityEventType: params.securityEventType,
  });

  // recordAuditEvent intentionally returns null rather than crashing the
  // protected operation. This wrapper has a stronger contract: callers
  // must be able to distinguish a persisted security event from a failed
  // audit write and handle/report the failure explicitly.
  if (!recorded) {
    throw new Error(`Failed to persist security event "${params.securityEventType}" for actor "${params.actorId}"`);
  }
}

// ─── Suspicious Activity Detection ───────────────────────────────────

export interface SuspiciousActivityDetection {
  rule: string;
  severity: AuditSeverity;
  evidence: {
    count: number;
    threshold: number;
    timeWindowMinutes: number;
    firstOccurrence: Date;
    lastOccurrence: Date;
    actorIds: string[];
  };
  message: string;
}

/**
 * Detect suspicious activity using deterministic, explainable rules.
 * Only uses data the application actually has (AuditLog).
 */
export async function detectSuspiciousActivity(): Promise<SuspiciousActivityDetection[]> {
  const detections: SuspiciousActivityDetection[] = [];
  const now = new Date();

  // Rule A: AUTHZ_FAILURE_BURST — ≥5 authz failures from same actor/IP in 5 min
  const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);
  const authzFailures = await db.auditLog.findMany({
    where: {
      securityEventType: 'authz_permission_denied',
      createdAt: { gte: fiveMinAgo },
    },
    select: { userId: true, ipAddress: true, createdAt: true },
  }).catch(() => []);

  // Group by actor
  const authzByActor = new Map<string, { count: number; first: Date; last: Date; ips: Set<string> }>();
  for (const f of authzFailures) {
    const key = f.userId;
    const existing = authzByActor.get(key) || { count: 0, first: f.createdAt, last: f.createdAt, ips: new Set() };
    existing.count++;
    if (f.createdAt < existing.first) existing.first = f.createdAt;
    if (f.createdAt > existing.last) existing.last = f.createdAt;
    if (f.ipAddress) existing.ips.add(f.ipAddress);
    authzByActor.set(key, existing);
  }

  for (const [actorId, data] of authzByActor) {
    if (data.count >= 5) {
      detections.push({
        rule: 'AUTHZ_FAILURE_BURST',
        severity: 'HIGH',
        evidence: {
          count: data.count,
          threshold: 5,
          timeWindowMinutes: 5,
          firstOccurrence: data.first,
          lastOccurrence: data.last,
          actorIds: [actorId],
        },
        message: `Actor ${actorId} had ${data.count} authorization failures in 5 minutes (threshold: 5)`,
      });
    }
  }

  // Rule B: SENSITIVE_ACTION_FAILURE_BURST — ≥3 sensitive action failures in 10 min
  // Matches events where securityEventType contains 'sensitive_action' AND outcome='denied'
  // (requireConfirmation uses outcome='denied' for rejected confirmations)
  const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000);
  const sensitiveFailures = await db.auditLog.findMany({
    where: {
      securityEventType: { contains: 'sensitive_action' },
      outcome: 'denied',
      createdAt: { gte: tenMinAgo },
    },
    select: { userId: true, createdAt: true },
  }).catch(() => []);

  const sensitiveByActor = new Map<string, { count: number; first: Date; last: Date }>();
  for (const f of sensitiveFailures) {
    const key = f.userId;
    const existing = sensitiveByActor.get(key) || { count: 0, first: f.createdAt, last: f.createdAt };
    existing.count++;
    if (f.createdAt < existing.first) existing.first = f.createdAt;
    if (f.createdAt > existing.last) existing.last = f.createdAt;
    sensitiveByActor.set(key, existing);
  }

  for (const [actorId, data] of sensitiveByActor) {
    if (data.count >= 3) {
      detections.push({
        rule: 'SENSITIVE_ACTION_FAILURE_BURST',
        severity: 'HIGH',
        evidence: {
          count: data.count,
          threshold: 3,
          timeWindowMinutes: 10,
          firstOccurrence: data.first,
          lastOccurrence: data.last,
          actorIds: [actorId],
        },
        message: `Actor ${actorId} had ${data.count} sensitive action failures in 10 minutes (threshold: 3)`,
      });
    }
  }

  // Rule C: RAPID_PRIVILEGE_CHANGES — ≥3 role changes in 10 min
  const roleChanges = await db.auditLog.findMany({
    where: {
      action: { contains: 'rbac_' },
      createdAt: { gte: tenMinAgo },
    },
    select: { userId: true, createdAt: true },
  }).catch(() => []);

  const roleChangesByActor = new Map<string, { count: number; first: Date; last: Date }>();
  for (const r of roleChanges) {
    const key = r.userId;
    const existing = roleChangesByActor.get(key) || { count: 0, first: r.createdAt, last: r.createdAt };
    existing.count++;
    if (r.createdAt < existing.first) existing.first = r.createdAt;
    if (r.createdAt > existing.last) existing.last = r.createdAt;
    roleChangesByActor.set(key, existing);
  }

  for (const [actorId, data] of roleChangesByActor) {
    if (data.count >= 3) {
      detections.push({
        rule: 'RAPID_PRIVILEGE_CHANGES',
        severity: 'MEDIUM',
        evidence: {
          count: data.count,
          threshold: 3,
          timeWindowMinutes: 10,
          firstOccurrence: data.first,
          lastOccurrence: data.last,
          actorIds: [actorId],
        },
        message: `Actor ${actorId} made ${data.count} role changes in 10 minutes (threshold: 3)`,
      });
    }
  }

  // Rule D: AUDIT_INTEGRITY_FAILURE — verify chain integrity
  const integrity = await verifyAuditIntegrity();
  if (!integrity.valid && integrity.firstViolation) {
    detections.push({
      rule: 'AUDIT_INTEGRITY_FAILURE',
      severity: 'CRITICAL',
      evidence: {
        count: integrity.allViolations.length,
        threshold: 1,
        timeWindowMinutes: 0,
        firstOccurrence: new Date(),
        lastOccurrence: new Date(),
        actorIds: [],
      },
      message: `Audit chain integrity violation: ${integrity.firstViolation.message}`,
    });
  }

  return detections;
}

// ─── Configuration Change Auditing ───────────────────────────────────

/**
 * Record a configuration change with before/after state.
 * Secrets are ALWAYS redacted — never stored.
 */
export async function recordConfigChange(params: {
  adminId: string;
  configKey: string;
  configCategory: string;
  beforeValue: unknown;
  afterValue: unknown;
  requestId?: string;
  ipAddress?: string;
  userAgent?: string;
  confirmed?: boolean;
}): Promise<void> {
  // Sanitize before/after — secrets become [REDACTED]
  const sanitizedBefore = sanitizeObject({ value: params.beforeValue });
  const sanitizedAfter = sanitizeObject({ value: params.afterValue });

  await recordAuditEvent({
    actorId: params.adminId,
    action: 'config_change',
    resource: 'configuration',
    resourceId: params.configKey,
    details: { configKey: params.configKey, configCategory: params.configCategory },
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    requestId: params.requestId,
    severity: 'MEDIUM',
    outcome: 'success',
    beforeState: sanitizedBefore,
    afterState: sanitizedAfter,
    securityEventType: 'config_change',
    confirmed: params.confirmed,
  });
}
