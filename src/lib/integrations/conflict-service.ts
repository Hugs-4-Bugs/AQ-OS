// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Sync Conflict Service (NEW-08)
//
// Listing and explicit resolution of pull-sync conflicts. Every read
// and write is tenant-scoped: a conflict is only accessible through a
// connection owned by the requesting user.
//
// Resolutions:
//   - source_wins  : apply the remote snapshot to the local lead —
//                    whitelisted fields only, never ids/ownership.
//   - target_wins  : keep the local lead untouched; the conflict is
//                    recorded as resolved.
//   - manual_merge : apply the provided manualData (validated against
//                    the whitelist) to the local lead.
//   - skipped      : dismiss the conflict without touching the lead.
//
// Every resolution updates the conflict row (status, resolution,
// resolvedBy, resolvedAt) and writes a best-effort audit entry.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { writeIntegrationAudit } from './connection-service';
import { TARGET_FIELD_WHITELIST, type TargetLeadField } from './field-mapping-service';

export type ConflictResolution = 'source_wins' | 'target_wins' | 'manual_merge' | 'skipped';

const RESOLUTIONS: ConflictResolution[] = ['source_wins', 'target_wins', 'manual_merge', 'skipped'];
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

interface ConflictRow {
  id: string;
  connectionId: string;
  runId: string | null;
  entityType: string;
  externalId: string;
  localId: string | null;
  localSnapshot: string | null;
  remoteSnapshot: string | null;
  status: string;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | string | null;
  createdAt: Date | string;
}

export interface ConflictView {
  id: string;
  connectionId: string;
  runId: string | null;
  entityType: string;
  externalId: string;
  localId: string | null;
  localSnapshot: Record<string, unknown> | null;
  remoteSnapshot: Record<string, unknown> | null;
  status: string;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | string | null;
  createdAt: Date | string;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function toView(row: ConflictRow): ConflictView {
  return {
    id: row.id,
    connectionId: row.connectionId,
    runId: row.runId ?? null,
    entityType: row.entityType,
    externalId: row.externalId,
    localId: row.localId ?? null,
    localSnapshot: safeJsonParse<Record<string, unknown> | null>(row.localSnapshot, null),
    remoteSnapshot: safeJsonParse<Record<string, unknown> | null>(row.remoteSnapshot, null),
    status: row.status,
    resolution: row.resolution ?? null,
    resolvedBy: row.resolvedBy ?? null,
    resolvedAt: row.resolvedAt ?? null,
    createdAt: row.createdAt,
  };
}

/** Only whitelisted lead fields may be restored from a snapshot. */
function whitelistedFieldsOnly(snapshot: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of TARGET_FIELD_WHITELIST) {
    const value = snapshot[field];
    if (value === null || value === undefined) continue;
    result[field] = typeof value === 'number' ? String(value) : String(value);
  }
  return result;
}

async function loadConflictForUser(conflictId: string, userId: string): Promise<ConflictRow> {
  const conflict = (await db.syncConflict.findFirst({
    where: { id: conflictId },
  })) as ConflictRow | null;
  if (!conflict) {
    throw new Error('Sync conflict not found');
  }
  // Tenant guard: the conflict is only reachable through a connection
  // owned by the requesting user.
  const connection = await db.integrationConnection.findFirst({
    where: { id: conflict.connectionId, userId },
    select: { id: true },
  });
  if (!connection) {
    throw new Error('Sync conflict not found (or not accessible for this user)');
  }
  return conflict;
}

// ── Listing ────────────────────────────────────────────────────────

export interface ListConflictsParams {
  connectionId: string;
  userId: string;
  page?: number;
  pageSize?: number;
  status?: 'pending' | 'resolved' | 'skipped' | 'all';
}

export async function listConflicts(params: ListConflictsParams): Promise<{
  conflicts: ConflictView[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const connection = await db.integrationConnection.findFirst({
    where: { id: params.connectionId, userId: params.userId },
    select: { id: true },
  });
  if (!connection) {
    throw new Error('Integration connection not found (or not accessible for this user)');
  }
  const page = Math.max(1, Math.floor(params.page ?? 1));
  const pageSize = Math.min(Math.max(1, Math.floor(params.pageSize ?? DEFAULT_PAGE_SIZE)), MAX_PAGE_SIZE);
  // Default listing is pending conflicts (the actionable queue);
  // pass status 'all' to include resolved/skipped history.
  const status = params.status ?? 'pending';
  const statusFilter = status === 'all' ? undefined : status;
  const where = { connectionId: params.connectionId, ...(statusFilter ? { status: statusFilter } : {}) };
  const total = await db.syncConflict.count({ where });
  const rows = (await db.syncConflict.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip: (page - 1) * pageSize,
    take: pageSize,
  })) as ConflictRow[];
  return { conflicts: rows.map(toView), total, page, pageSize };
}

// ── Resolution ─────────────────────────────────────────────────────

export interface ResolveConflictParams {
  conflictId: string;
  userId: string;
  resolution: ConflictResolution;
  /** Required for manual_merge — validated against the target whitelist. */
  manualData?: Record<string, unknown>;
  now?: Date;
}

export interface ResolveConflictResult {
  conflict: ConflictView;
  appliedFields: string[];
}

export async function resolveConflict(params: ResolveConflictParams): Promise<ResolveConflictResult> {
  const now = params.now ?? new Date();
  if (!RESOLUTIONS.includes(params.resolution)) {
    throw new Error(`resolution must be one of: ${RESOLUTIONS.join(', ')}`);
  }
  const conflict = await loadConflictForUser(params.conflictId, params.userId);
  if (conflict.status !== 'pending') {
    throw new Error(`Conflict is already ${conflict.status} (resolution: ${conflict.resolution ?? 'none'})`);
  }

  let appliedFields: string[] = [];

  if (params.resolution === 'source_wins') {
    const remoteSnapshot = safeJsonParse<Record<string, unknown>>(conflict.remoteSnapshot, {});
    const leadData = whitelistedFieldsOnly(remoteSnapshot);
    if (Object.keys(leadData).length === 0) {
      throw new Error('source_wins resolution failed: the remote snapshot has no whitelisted lead fields to apply');
    }
    if (!conflict.localId) {
      throw new Error('source_wins resolution failed: the conflict has no linked local lead');
    }
    await db.lead.update({ where: { id: conflict.localId }, data: leadData });
    appliedFields = Object.keys(leadData);
  }

  if (params.resolution === 'manual_merge') {
    if (!params.manualData || typeof params.manualData !== 'object' || Array.isArray(params.manualData)) {
      throw new Error('manual_merge resolution requires manualData (an object of lead field values)');
    }
    if (!conflict.localId) {
      throw new Error('manual_merge resolution failed: the conflict has no linked local lead');
    }
    const leadData: Record<string, string> = {};
    for (const [field, value] of Object.entries(params.manualData)) {
      if (!(TARGET_FIELD_WHITELIST as readonly string[]).includes(field)) {
        throw new Error(
          `manual_merge field "${field}" is not an allowed Lead field. Allowed fields: ${TARGET_FIELD_WHITELIST.join(', ')}`
        );
      }
      if (value === null || value === undefined) continue;
      leadData[field as TargetLeadField] = typeof value === 'number' ? String(value) : String(value);
    }
    if (Object.keys(leadData).length === 0) {
      throw new Error('manual_merge resolution requires at least one non-empty lead field value');
    }
    await db.lead.update({ where: { id: conflict.localId }, data: leadData });
    appliedFields = Object.keys(leadData);
  }

  const finalStatus = params.resolution === 'skipped' ? 'skipped' : 'resolved';
  const updatedRow = (await db.syncConflict.update({
    where: { id: conflict.id },
    data: {
      status: finalStatus,
      resolution: params.resolution,
      resolvedBy: params.userId,
      resolvedAt: now,
    },
  })) as ConflictRow;

  await writeIntegrationAudit({
    userId: params.userId,
    action: params.resolution === 'skipped' ? 'integration_conflict_skipped' : 'integration_conflict_resolved',
    resourceId: conflict.connectionId,
    details: { conflictId: conflict.id, externalId: conflict.externalId, resolution: params.resolution, appliedFields },
  });

  return { conflict: toView(updatedRow), appliedFields };
}
