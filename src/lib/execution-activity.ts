// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Phase 25 Execution Activity Service
//
// Unified execution/activity event log that records discrete events
// (status transitions, retry events, cancellations, per-lead outcomes)
// for the Phase 24 execution engine.
//
// Design principles:
//   · BEST-EFFORT logging — if the DB write fails, execution MUST
//     continue normally. Tracking never breaks the execution engine.
//   · ADDITIVE — does not modify any existing Phase 24 tables/columns.
//   · OWNERSHIP-SCOPED — every activity record carries a userId for
//     cross-user isolation (User B can never see User A's activities).
//   · Uses the existing Phase 24 execution engine as the source of
//     truth — activity records are written AT the actual transition
//     points in runner.ts / workflow-batch.ts, not from a parallel
//     mock layer.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { warn as logWarn } from '@/lib/logger';

// ===== Types =====

export type ExecutionEventType =
  | 'RUN_QUEUED'
  | 'RUN_STARTED'
  | 'RUN_COMPLETED'
  | 'RUN_FAILED'
  | 'RUN_CANCELLED'
  | 'RETRY_INITIATED'
  | 'RESUME_INITIATED'
  | 'EXECUTION_CREATED'
  | 'EXECUTION_CHARGED'
  | 'LEAD_COMPLETED'
  | 'LEAD_FAILED'
  | 'LEAD_DISCOVERED'
  | 'SETTLE_FINALIZED'
  // Phase 26 — model-level events (detail carries provider/model/
  // invocationKey/durationMs/error; best-effort, same as all events).
  | 'MODEL_STARTED'
  | 'MODEL_COMPLETED'
  | 'MODEL_FAILED'
  | 'MODEL_CANCELLED';

export interface LogActivityParams {
  runId?: string;
  executionId?: string;
  leadId?: string;
  eventType: ExecutionEventType;
  type?: string;
  metadata?: Record<string, unknown>;
  fromStatus?: string;
  toStatus?: string;
  detail?: string;
  userId: string;
}

export interface ExecutionActivityRecord {
  id: string;
  runId: string | null;
  executionId: string | null;
  leadId: string | null;
  eventType: string;
  fromStatus: string | null;
  toStatus: string | null;
  detail: string | null;
  userId: string;
  createdAt: Date;
}

const MAX_ACTIVITY_DETAIL_BYTES = 4 * 1024;
const MAX_ACTIVITY_METADATA_BYTES = 2 * 1024;
const SENSITIVE_ACTIVITY_KEY = /api.?key|credential|secret|password|authorization|prompt|content|raw.?response|headers|tool.?input|tool.?output|access.?token|refresh.?token|stack/i;

function boundedActivityMetadata(metadata: Record<string, unknown>): string {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata).slice(0, 30)) {
    if (SENSITIVE_ACTIVITY_KEY.test(key)) safe[key] = '[REDACTED]';
    else if (typeof value === 'string') safe[key] = value.slice(0, 300);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safe[key] = value;
    else safe[key] = '[OMITTED]';
  }
  const serialized = JSON.stringify(safe);
  return Buffer.byteLength(serialized, 'utf8') <= MAX_ACTIVITY_METADATA_BYTES
    ? serialized
    : JSON.stringify({ truncated: true, keys: Object.keys(safe).slice(0, 10) });
}

function boundedActivityDetail(value: string): string {
  const sanitized = value
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]');
  if (Buffer.byteLength(sanitized, 'utf8') <= MAX_ACTIVITY_DETAIL_BYTES) return sanitized;
  let low = 0;
  let high = sanitized.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(sanitized.slice(0, mid), 'utf8') <= MAX_ACTIVITY_DETAIL_BYTES - 24) low = mid;
    else high = mid - 1;
  }
  return sanitized.slice(0, low) + '\n[TRUNCATED]';
}

// ===== Logging (best-effort — never throws) =====

/**
 * Record an execution activity event. This is BEST-EFFORT: if the DB
 * write fails (table missing, DB error, etc.), the error is caught and
 * logged as a warning — execution continues normally. Tracking must
 * NEVER break the Phase 24 execution engine.
 *
 * Called from the actual transition points in runner.ts (not from a
 * parallel mock layer).
 */
export async function logExecutionActivity(
  params: LogActivityParams
): Promise<void> {
  try {
    await db.executionActivity.create({
      data: {
        runId: params.runId || null,
        executionId: params.executionId || null,
        leadId: params.leadId || null,
        eventType: params.eventType,
        fromStatus: params.fromStatus || null,
        toStatus: params.toStatus || null,
        detail: boundedActivityDetail([
          params.detail ? boundedActivityDetail(params.detail) : null,
          params.metadata ? `metadata=${boundedActivityMetadata(params.metadata)}` : null,
        ].filter(Boolean).join(' | ') || '') || null,
        userId: params.userId,
      },
    });
  } catch (error: unknown) {
    // Best-effort — tracking must NEVER break execution.
    logWarn('Execution activity persistence failed (non-fatal)', { service: 'execution-activity' }, {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
  }
}

// ===== Query helpers =====

/**
 * Get all activity records for a specific AutopilotRun.
 * Ownership-scoped: only returns records for the given userId.
 */
export async function getActivityForRun(
  runId: string,
  userId: string
): Promise<ExecutionActivityRecord[]> {
  return db.executionActivity.findMany({
    where: { runId, userId },
    orderBy: { createdAt: 'asc' },
    take: 500, // bounded — prevent unbounded queries
  });
}

/**
 * Get all activity records for a specific WorkflowExecution.
 * Ownership-scoped.
 */
export async function getActivityForExecution(
  executionId: string,
  userId: string
): Promise<ExecutionActivityRecord[]> {
  return db.executionActivity.findMany({
    where: { executionId, userId },
    orderBy: { createdAt: 'asc' },
    take: 500,
  });
}

/**
 * Get recent activity for a user (paginated).
 * Used for dashboard/activity-feed UI.
 */
export async function getRecentActivity(
  userId: string,
  limit: number = 50
): Promise<ExecutionActivityRecord[]> {
  return db.executionActivity.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: Math.min(limit, 200),
  });
}
