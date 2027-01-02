// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Sync Engine (NEW-08)
//
// Executes one pull or push run for an integration connection, with:
//   - tenant scoping (every lookup and write is userId-bounded),
//   - resumable cursors (persisted per batch; a failed run keeps its
//     last good cursor so a rerun continues where it stopped),
//   - duplicate prevention via deterministic lead linkage (see below),
//   - conflict detection + policy resolution (never silent overwrites),
//   - honest counters, bounded diagnostics and lastHealth reporting.
//
// LEAD LINKAGE (duplicate prevention — no extra tables allowed):
//   1. Provenance marker tag `ext:<connectorId>:<externalId>` written to
//      Lead.tags when the sync creates or updates a lead — exact,
//      connection-scoped externalId → leadId linkage.
//   2. Otherwise: exact email match (mapping email with the `lowercase`
//      transform is recommended for normalization).
//   3. Otherwise: businessName + city normalized key (the same dedupe-key
//      approach as src/lib/crm/import-export-service.ts).
//   4. Otherwise: create a new lead with provenance source
//      `integration:<connectorId>`.
//
// CONFLICT DETECTION (pull):
//   A record with a field-level difference against its linked lead is
//   applied immediately ONLY when the remote modifiedAt is strictly newer
//   than the local lead's updatedAt. Otherwise (local edited after the
//   remote data, or no comparable remote timestamp) it is a conflict:
//     - source_wins  → apply the remote diff
//     - target_wins  → keep local (skipped)
//     - newest_wins  → compare timestamps when possible, else degrade
//                      to a manual pending SyncConflict
//     - manual       → pending SyncConflict row, nothing applied
//   NEVER silently overwritten: every conflict that is not resolved by
//   the policy itself is recorded as a pending SyncConflict (deduped per
//   (connectionId, externalId) so repeated syncs do not flood the queue).
//
// STATUS GUARD: only connections in status 'active' may sync. The route
// layer additionally maps this to HTTP 409. Activation itself requires a
// passing connection test (see connection-service.ts) — that pair of
// rules is the human-approval boundary for external side effects.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { decryptCredential } from '@/lib/crypto/encryption';
import { getConnector, type ExternalRecord, type Transport } from './connector-registry';
import { mapRecord, type FieldMapping } from './field-mapping-service';
import { writeIntegrationAudit } from './connection-service';

const BATCH_LIMIT = 100;
const DEFAULT_MAX_RECORDS = 1000;
const MAX_RECORDS_CEILING = 10000;
const DIAGNOSTIC_LIMIT = 20;
const ERROR_TEXT_LIMIT = 500;
const AUTO_PAUSE_FAILURE_THRESHOLD = 3;
const EPOCH = '1970-01-01T00:00:00.000Z';

export type SyncDirection = 'pull' | 'push';

export interface PushCursor {
  since: string;
  retryIds: string[];
}

export interface SyncCursorState {
  pull?: unknown;
  push?: PushCursor;
}

export interface RunSyncParams {
  connectionId: string;
  userId: string;
  direction?: SyncDirection;
  transport: Transport;
  maxRecords?: number;
  now?: Date;
}

export interface SyncCounts {
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  conflictsDetected: number;
}

export interface RunSyncResult {
  ok: boolean;
  runId: string;
  connectionId: string;
  direction: SyncDirection;
  status: 'completed' | 'failed';
  counts: SyncCounts;
  cursor: SyncCursorState;
  pendingConflicts: number;
  diagnostics: string[];
  error?: string;
}

// ── Small helpers ──────────────────────────────────────────────────

interface ConnectionRow {
  id: string;
  userId: string;
  orgId: string | null;
  connectorId: string;
  status: string;
  config: string;
  credentialsEncrypted: string | null;
  fieldMappings: string;
  conflictPolicy: string;
  syncDirection: string;
  lastCursor: string | null;
  lastHealth: string;
}

interface LeadRow {
  id: string;
  userId: string | null;
  businessName: string;
  email: string | null;
  phone: string | null;
  website: string | null;
  city: string | null;
  country: string | null;
  niche: string | null;
  ownerName: string | null;
  notes: string | null;
  tags: string;
  source: string | null;
  updatedAt: Date | string;
  [key: string]: unknown;
}

function bounded(text: string, limit = ERROR_TEXT_LIMIT): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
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

function parseCursorState(lastCursor: string | null | undefined): SyncCursorState {
  const parsed = safeJsonParse<Partial<SyncCursorState>>(lastCursor, {});
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function normalizePushCursor(cursor: unknown): PushCursor {
  if (cursor && typeof cursor === 'object' && typeof (cursor as PushCursor).since === 'string') {
    const retry = (cursor as { retryIds?: unknown }).retryIds;
    return {
      since: (cursor as PushCursor).since,
      retryIds: Array.isArray(retry) ? retry.filter((id): id is string => typeof id === 'string') : [],
    };
  }
  return { since: EPOCH, retryIds: [] };
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function toIso(value: unknown): string {
  const date = toDate(value);
  return date ? date.toISOString() : EPOCH;
}

function normalizeKeyPart(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

/** businessName|city dedupe key (same approach as crm/import-export-service). */
function businessCityKey(businessName: unknown, city: unknown): string {
  return `${normalizeKeyPart(businessName)}|${normalizeKeyPart(city)}`;
}

/** `"` and `\` are stripped so the marker stays a single JSON tag token. */
function sanitizeMarkerPart(text: string): string {
  return text.replace(/["\\]/g, '');
}

function extMarker(connectorId: string, externalId: string): string {
  return `ext:${connectorId}:${sanitizeMarkerPart(externalId)}`;
}

function parseTags(tags: unknown): string[] {
  const parsed = safeJsonParse<unknown>(typeof tags === 'string' ? tags : null, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((tag): tag is string => typeof tag === 'string');
}

function extractExternalIdFromTags(tags: unknown, connectorId: string): string | null {
  const prefix = `ext:${connectorId}:`;
  for (const tag of parseTags(tags)) {
    if (tag.startsWith(prefix) && tag.length > prefix.length) return tag.slice(prefix.length);
  }
  return null;
}

function buildCredentials(connection: ConnectionRow): Record<string, string> {
  if (!connection.credentialsEncrypted) return {};
  try {
    const decrypted = decryptCredential(connection.credentialsEncrypted);
    const parsed = safeJsonParse<unknown>(decrypted, {});
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      );
    }
    return {};
  } catch {
    // Undecryptable credentials are treated as absent — honest health
    // reporting happens at the connection level, sync continues without.
    return {};
  }
}

/** Whitelisted-field snapshot of a lead (for conflict rows). */
function leadSnapshot(lead: LeadRow): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const field of ['businessName', 'website', 'email', 'phone', 'city', 'country', 'niche', 'ownerName', 'notes']) {
    snapshot[field] = (lead[field] as string | null) ?? null;
  }
  snapshot.updatedAt = toIso(lead.updatedAt);
  return snapshot;
}

/** Fields where the mapped remote value differs from the local value. */
function diffLead(lead: LeadRow, leadData: Record<string, string>): Record<string, string> {
  const diff: Record<string, string> = {};
  for (const [field, value] of Object.entries(leadData)) {
    const current = lead[field];
    if (String(current ?? '') !== String(value ?? '')) {
      diff[field] = value;
    }
  }
  return diff;
}

function addDiagnostic(diagnostics: string[], message: string): void {
  if (diagnostics.length < DIAGNOSTIC_LIMIT) diagnostics.push(bounded(message, 240));
}

// ── Per-batch cursor persistence ────────────────────────────────────

async function persistPullCursor(
  connectionId: string,
  state: SyncCursorState,
  pullCursor: unknown,
  runId: string,
  counts: SyncCounts
): Promise<void> {
  state.pull = pullCursor;
  await db.integrationConnection.update({
    where: { id: connectionId },
    data: { lastCursor: JSON.stringify(state) },
  });
  await db.syncRun.update({
    where: { id: runId },
    data: {
      cursor: JSON.stringify(pullCursor),
      recordsProcessed: counts.processed,
      recordsCreated: counts.created,
      recordsUpdated: counts.updated,
      recordsSkipped: counts.skipped,
      conflictsDetected: counts.conflictsDetected,
    },
  });
}

// ── Pull record processing ─────────────────────────────────────────

interface PullOutcome {
  created: boolean;
  updated: boolean;
  skipped: boolean;
  conflictRow: boolean;
}

async function processPullRecord(
  connection: ConnectionRow,
  runId: string,
  mappings: FieldMapping[],
  record: ExternalRecord,
  counts: SyncCounts,
  diagnostics: string[]
): Promise<PullOutcome> {
  const externalId = typeof record?.externalId === 'string' ? record.externalId : '';
  if (!externalId) {
    counts.processed++;
    counts.skipped++;
    addDiagnostic(diagnostics, 'record without externalId skipped');
    return { created: false, updated: false, skipped: true, conflictRow: false };
  }
  counts.processed++;

  const mapped = mapRecord(record?.data ?? {}, mappings);
  const leadData: Record<string, string> = {};
  for (const [field, value] of Object.entries(mapped)) {
    // All whitelisted Lead columns are String — coerce numbers so a
    // number_coerce transform never breaks the write.
    leadData[field] = typeof value === 'number' ? String(value) : String(value);
  }
  if (!leadData.businessName) {
    counts.skipped++;
    addDiagnostic(
      diagnostics,
      `record "${externalId}" skipped: no businessName after field mapping (a lead cannot be created or matched without it)`
    );
    return { created: false, updated: false, skipped: true, conflictRow: false };
  }

  const marker = extMarker(connection.connectorId, externalId);
  const tenantLeadWhere = { userId: connection.userId };

  // Linkage tier 1 — exact externalId provenance marker tag.
  let lead = await db.lead.findFirst({
    where: { ...tenantLeadWhere, tags: { contains: `"${marker}"` } },
  });
  // Linkage tier 2 — exact email match.
  if (!lead && leadData.email) {
    lead = await db.lead.findFirst({ where: { ...tenantLeadWhere, email: leadData.email } });
  }
  // Linkage tier 3 — businessName + city dedupe key.
  if (!lead) {
    const candidate = await db.lead.findFirst({
      where: { ...tenantLeadWhere, businessName: leadData.businessName },
    });
    if (
      candidate &&
      businessCityKey(candidate.businessName, candidate.city) === businessCityKey(leadData.businessName, leadData.city)
    ) {
      lead = candidate;
    }
  }

  if (!lead) {
    // leadData is a plain Record; businessName presence was verified
    // above, so the cast documents that invariant to Prisma's typed input.
    await db.lead.create({
      data: {
        userId: connection.userId,
        orgId: connection.orgId ?? null,
        ...leadData,
        source: `integration:${connection.connectorId}`,
        tags: JSON.stringify([marker]),
      } as Parameters<typeof db.lead.create>[0]['data'],
    });
    counts.created++;
    return { created: true, updated: false, skipped: false, conflictRow: false };
  }

  const diff = diffLead(lead as LeadRow, leadData);
  if (Object.keys(diff).length === 0) {
    counts.skipped++;
    return { created: false, updated: false, skipped: true, conflictRow: false };
  }

  const remoteModified = toDate(record.modifiedAt);
  const localUpdated = toDate((lead as LeadRow).updatedAt);
  const remoteStrictlyNewer =
    remoteModified !== null && localUpdated !== null && remoteModified.getTime() > localUpdated.getTime();

  const applyUpdate = async () => {
    const tags = parseTags((lead as LeadRow).tags);
    const data: Record<string, unknown> = { ...diff };
    if (!tags.includes(marker)) {
      data.tags = JSON.stringify([...tags, marker]);
    }
    await db.lead.update({ where: { id: (lead as LeadRow).id }, data });
    counts.updated++;
  };

  const recordPendingConflict = async () => {
    const payload = {
      localId: (lead as LeadRow).id,
      localSnapshot: JSON.stringify(leadSnapshot(lead as LeadRow)),
      remoteSnapshot: JSON.stringify({
        ...leadData,
        externalId,
        modifiedAt: record.modifiedAt ?? null,
      }),
    };
    const existing = await db.syncConflict.findFirst({
      where: { connectionId: connection.id, externalId, status: 'pending' },
    });
    if (existing) {
      // Duplicate prevention for the conflict queue itself: refresh the
      // existing pending conflict instead of stacking rows.
      await db.syncConflict.update({ where: { id: existing.id }, data: { runId, ...payload } });
    } else {
      await db.syncConflict.create({
        data: { connectionId: connection.id, runId, entityType: 'lead', externalId, status: 'pending', ...payload },
      });
    }
    counts.skipped++;
  };

  const policy = connection.conflictPolicy;
  if (remoteStrictlyNewer) {
    // Remote is strictly newer than the last local edit — normal update.
    await applyUpdate();
    return { created: false, updated: true, skipped: false, conflictRow: false };
  }

  // Conflict: local was edited after the remote data (or timestamps are
  // not comparable). Never silently overwrite — resolve per policy.
  counts.conflictsDetected++;
  if (policy === 'source_wins') {
    await applyUpdate();
    return { created: false, updated: true, skipped: false, conflictRow: false };
  }
  if (policy === 'target_wins') {
    counts.skipped++;
    addDiagnostic(diagnostics, `conflict on "${externalId}" kept local (policy: target_wins)`);
    return { created: false, updated: false, skipped: true, conflictRow: false };
  }
  if (policy === 'newest_wins') {
    if (remoteModified !== null && localUpdated !== null) {
      // Local is at-or-after the remote modification — keep local.
      counts.skipped++;
      return { created: false, updated: false, skipped: true, conflictRow: false };
    }
    // No comparable remote timestamp — degrade to a manual conflict.
    await recordPendingConflict();
    return { created: false, updated: false, skipped: true, conflictRow: true };
  }
  // 'manual' (and any unknown policy, defensively): human resolution required.
  await recordPendingConflict();
  return { created: false, updated: false, skipped: true, conflictRow: true };
}

// ── Push ───────────────────────────────────────────────────────────

async function runPush(
  connection: ConnectionRow,
  runId: string,
  adapter: { push: (ctx: unknown, records: unknown[]) => Promise<{ delivered: number; failed: { externalId: string; error: string }[] }> },
  ctx: unknown,
  mappings: FieldMapping[],
  counts: SyncCounts,
  effectiveMax: number,
  diagnostics: string[]
): Promise<{ cursor: PushCursor; errorSummary: string | null }> {
  const state = parseCursorState(connection.lastCursor);
  const previous = normalizePushCursor(state.push);

  const outbound = new Map<string, { leadId: string; externalId: string; data: Record<string, unknown> }>();
  const toOutbound = (lead: LeadRow) => {
    const externalId = extractExternalIdFromTags(lead.tags, connection.connectorId) ?? lead.id;
    const data: Record<string, unknown> = {};
    for (const mapping of mappings) {
      const value = (lead as Record<string, unknown>)[mapping.target];
      if (value !== null && value !== undefined) data[mapping.source] = value;
    }
    outbound.set(lead.id, { leadId: lead.id, externalId, data });
  };

  // Retry queue first (records that failed delivery on a previous run).
  if (previous.retryIds.length > 0) {
    const retryLeads = await db.lead.findMany({
      where: { userId: connection.userId, id: { in: previous.retryIds } },
    });
    for (const lead of retryLeads as LeadRow[]) toOutbound(lead);
  }

  // Then leads updated since the last successful push cursor.
  let since = previous.since;
  while (outbound.size < effectiveMax) {
    const limit = Math.min(BATCH_LIMIT, effectiveMax - outbound.size);
    const batch = (await db.lead.findMany({
      where: { userId: connection.userId, updatedAt: { gt: new Date(since) } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    })) as LeadRow[];
    for (const lead of batch) toOutbound(lead);
    if (batch.length === 0) break;
    since = toIso(batch[batch.length - 1].updatedAt);
    if (batch.length < limit) break;
  }

  const records = [...outbound.values()].slice(0, effectiveMax);
  if (records.length === 0) {
    return { cursor: { since, retryIds: [] }, errorSummary: null };
  }

  counts.processed = records.length;
  const result = await adapter.push(ctx, records);
  counts.updated = result.delivered;
  const deliveredExternalIds = new Set<string>();
  // delivered count is reported by the adapter; failures are listed
  // honestly (NOT thrown) and queued for retry.
  const failedByExternalId = new Map(result.failed.map((f) => [f.externalId, f.error]));
  const failedLeadIds: string[] = [];
  for (const record of records) {
    if (failedByExternalId.has(record.externalId)) {
      failedLeadIds.push(record.leadId);
      addDiagnostic(diagnostics, `push failed for "${record.externalId}": ${failedByExternalId.get(record.externalId)}`);
    } else {
      deliveredExternalIds.add(record.externalId);
    }
  }
  const errorSummary =
    failedLeadIds.length > 0
      ? bounded(
          `push completed with ${failedLeadIds.length} failed delivery(ies): ${[...failedByExternalId.entries()]
            .slice(0, 10)
            .map(([externalId, error]) => `${externalId}: ${error}`)
            .join('; ')}`
        )
      : null;

  // Retry/recovery: failed leadIds are carried in the cursor and retried
  // on the next run; delivered ones are never re-sent.
  const deliveredLeadIds = new Set(records.filter((r) => deliveredExternalIds.has(r.externalId)).map((r) => r.leadId));
  const nextRetryIds = [
    ...new Set([...previous.retryIds.filter((id) => !deliveredLeadIds.has(id)), ...failedLeadIds]),
  ];

  return { cursor: { since, retryIds: nextRetryIds }, errorSummary };
}

// ── Main entry point ──────────────────────────────────────────────

export async function runSync(params: RunSyncParams): Promise<RunSyncResult> {
  const now = params.now ?? new Date();
  const connection = (await db.integrationConnection.findFirst({
    where: { id: params.connectionId, userId: params.userId },
  })) as ConnectionRow | null;
  if (!connection) {
    throw new Error('Integration connection not found (or not accessible for this user)');
  }
  if (connection.status !== 'active') {
    throw new Error(
      `Connection must be in status "active" to run a sync (current status: "${connection.status}"). Test and activate the connection first.`
    );
  }

  const adapter = getConnector(connection.connectorId);
  // bidirectional connections default to pull; pass direction explicitly
  // to run the push leg (documented).
  const direction: SyncDirection =
    params.direction ?? (connection.syncDirection === 'push' ? 'push' : 'pull');
  if (direction === 'push' && !adapter.capabilities.push) {
    throw new Error(`Connector "${connection.connectorId}" does not support push`);
  }

  const mappings = safeJsonParse<unknown>(connection.fieldMappings, []);
  const fieldMappings: FieldMapping[] = Array.isArray(mappings) ? (mappings as FieldMapping[]) : [];
  const ctx = {
    config: safeJsonParse<Record<string, unknown>>(connection.config, {}),
    credentials: buildCredentials(connection),
    transport: params.transport,
  };

  const run = await db.syncRun.create({
    data: {
      connectionId: connection.id,
      direction,
      status: 'running',
      startedAt: now,
      recordsProcessed: 0,
      recordsCreated: 0,
      recordsUpdated: 0,
      recordsSkipped: 0,
      conflictsDetected: 0,
    },
  });

  const counts: SyncCounts = { processed: 0, created: 0, updated: 0, skipped: 0, conflictsDetected: 0 };
  const diagnostics: string[] = [];
  let pendingConflictRows = 0;
  const effectiveMax = Math.max(1, Math.min(params.maxRecords ?? DEFAULT_MAX_RECORDS, MAX_RECORDS_CEILING));
  const state = parseCursorState(connection.lastCursor);

  try {
    let errorSummary: string | null = null;

    if (direction === 'pull') {
      let pullCursor = state.pull;
      while (true) {
        const remaining = effectiveMax - counts.processed;
        if (remaining <= 0) {
          addDiagnostic(diagnostics, `maxRecords cap of ${effectiveMax} reached — rerun the sync to continue from the persisted cursor`);
          break;
        }
        const limit = Math.min(BATCH_LIMIT, remaining);
        const batch = await adapter.pull(ctx, pullCursor, limit);
        if (!batch || !Array.isArray(batch.records)) {
          throw new Error('connector pull() returned an invalid batch (records must be an array)');
        }
        if (batch.records.length === 0) break; // defensive: never loop on empty batches
        // Contract: adapters respect batchLimit (= min(BATCH_LIMIT, remaining
        // capacity)). Defensive slice so a misbehaving adapter can never push
        // the run past the maxRecords cap.
        const records = batch.records.slice(0, limit);
        for (const record of records) {
          const outcome = await processPullRecord(connection, run.id, fieldMappings, record, counts, diagnostics);
          if (outcome.conflictRow) pendingConflictRows++;
        }
        pullCursor = batch.nextCursor;
        // Per-batch cursor persistence — a crash mid-run keeps the last
        // good cursor, so a rerun resumes from here.
        await persistPullCursor(connection.id, state, pullCursor, run.id, counts);
        if (!batch.hasMore) break;
      }
    } else {
      const pushOutcome = await runPush(
        connection,
        run.id,
        adapter as unknown as {
          push: (ctx: unknown, records: unknown[]) => Promise<{ delivered: number; failed: { externalId: string; error: string }[] }>;
        },
        ctx,
        fieldMappings,
        counts,
        effectiveMax,
        diagnostics
      );
      state.push = pushOutcome.cursor;
      errorSummary = pushOutcome.errorSummary;
    }

    const detail =
      direction === 'pull'
        ? `pull completed: ${counts.processed} processed, ${counts.created} created, ${counts.updated} updated, ${counts.skipped} skipped, ${counts.conflictsDetected} conflict(s) detected`
        : `push completed: ${counts.updated} delivered${counts.processed - counts.updated > 0 ? `, ${counts.processed - counts.updated} failed` : ''}`;

    try {
      await db.syncRun.update({
        where: { id: run.id },
        data: {
          status: 'completed',
          recordsProcessed: counts.processed,
          recordsCreated: counts.created,
          recordsUpdated: counts.updated,
          recordsSkipped: counts.skipped,
          conflictsDetected: counts.conflictsDetected,
          cursor: JSON.stringify(direction === 'pull' ? state.pull : state.push),
          error: errorSummary,
          finishedAt: now,
        },
      });
      await db.integrationConnection.update({
        where: { id: connection.id },
        data: {
          lastCursor: JSON.stringify(state),
          lastHealth: JSON.stringify({ ok: true, checkedAt: now.toISOString(), detail, consecutiveFailures: 0 }),
        },
      });
    } catch (persistError) {
      addDiagnostic(diagnostics, `failed to persist completed run state: ${persistError instanceof Error ? persistError.message : 'unknown error'}`);
    }
    await writeIntegrationAudit({
      userId: params.userId,
      action: 'integration_sync_run',
      resourceId: connection.id,
      details: { runId: run.id, direction, status: 'completed', ...counts },
    });

    return {
      ok: true,
      runId: run.id,
      connectionId: connection.id,
      direction,
      status: 'completed',
      counts,
      cursor: state,
      pendingConflicts: pendingConflictRows,
      diagnostics,
      ...(errorSummary ? { error: errorSummary } : {}),
    };
  } catch (error) {
    const message = bounded(error instanceof Error ? error.message : 'sync failed for an unknown reason');
    const detail = `sync failed: ${message}`;
    try {
      await db.syncRun.update({
        where: { id: run.id },
        data: {
          status: 'failed',
          error: message,
          finishedAt: now,
          recordsProcessed: counts.processed,
          recordsCreated: counts.created,
          recordsUpdated: counts.updated,
          recordsSkipped: counts.skipped,
          conflictsDetected: counts.conflictsDetected,
          // Last good cursor: rerun continues from here (recovery).
          cursor: JSON.stringify(direction === 'pull' ? state.pull : state.push),
        },
      });

      // Health monitoring: consecutive failures are tracked in lastHealth
      // and the connection is auto-paused after repeated failures.
      const previousHealth = safeJsonParse<{ consecutiveFailures?: number }>(connection.lastHealth, {});
      const failures = (typeof previousHealth.consecutiveFailures === 'number' ? previousHealth.consecutiveFailures : 0) + 1;
      const shouldAutoPause = failures >= AUTO_PAUSE_FAILURE_THRESHOLD;
      await db.integrationConnection.update({
        where: { id: connection.id },
        data: {
          lastCursor: JSON.stringify(state),
          lastHealth: JSON.stringify({ ok: false, checkedAt: now.toISOString(), detail, consecutiveFailures: failures }),
          ...(shouldAutoPause ? { status: 'paused' } : {}),
        },
      });
      if (shouldAutoPause) {
        addDiagnostic(diagnostics, `connection auto-paused after ${failures} consecutive failed sync run(s)`);
      }
    } catch (persistError) {
      addDiagnostic(diagnostics, `failed to persist failed-run state: ${persistError instanceof Error ? persistError.message : 'unknown error'}`);
    }
    await writeIntegrationAudit({
      userId: params.userId,
      action: 'integration_sync_run',
      resourceId: connection.id,
      details: { runId: run.id, direction, status: 'failed', error: message, ...counts },
    });

    return {
      ok: false,
      runId: run.id,
      connectionId: connection.id,
      direction,
      status: 'failed',
      counts,
      cursor: state,
      pendingConflicts: 0,
      diagnostics,
      error: message,
    };
  }
}
