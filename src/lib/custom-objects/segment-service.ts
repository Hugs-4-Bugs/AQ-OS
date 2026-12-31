// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Segment Service (NEW-11, issue #255)
//
// S3: segments = a DEFINITION (saved F3 filter list) + a COUNT.
//
// Permission model (honest, not permissive):
// - Any member may create PERSONAL segments (isShared=false).
// - Only workspace owners and admins may create or set isShared=true —
//   a member attempting it is refused with an honest message.
// - Owners/admins can update or delete any segment (including sharing
//   a personal one); a member only their own personal segment.
// - Members see the workspace's shared segments plus their own personal
//   ones. Another member's personal segment never resolves (not_found
//   — existence is never leaked).
//
// Honesty rules enforced here:
// - Every filters list is validated against the object's REAL field
//   definitions through buildRecordFilters (F3 vocabulary): unknown
//   fields and type-incompatible ops are rejected by name.
// - previewSegmentCount returns a COUNT ONLY — { count,
//   filterDefinition, computedAt }. No record lists, no messaging
//   affordances: a segment is a definition and a count.
// - The count is computed through the SAME bounded-scan shape as
//   listRecords: with filters, at most MAX_FILTER_SCAN (10,000) records
//   are scanned in memory. Beyond that the service refuses with
//   too_large rather than returning a wrong count.
// - Every transition writes a best-effort AuditLog row.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  buildRecordFilters,
  type RecordFilter,
  type FilterableFieldDef,
} from '@/lib/custom-objects/query';
import { MAX_FILTER_SCAN } from '@/lib/custom-objects/record-service';
import type { WorkspaceActor } from '@/lib/custom-objects/custom-object-service';

// ── Vocabulary ──────────────────────────────────────────────────────

export const MAX_SEGMENT_NAME_LENGTH = 80;

export type SegmentResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large';

export type SegmentResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: SegmentResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface CreateSegmentInput {
  objectId: string;
  name: string;
  /** F3 filter list — validated against the object's field definitions. */
  filters?: RecordFilter[] | null;
  isShared?: boolean;
}

export interface UpdateSegmentInput {
  objectId: string;
  segmentId: string;
  name?: string;
  filters?: RecordFilter[] | null;
  isShared?: boolean;
}

interface SegmentRow {
  id: string;
  objectId: string;
  name: string;
  filters: string;
  isShared: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

interface FieldRow {
  objectId: string;
  apiName: string;
  fieldType: string;
}

// ── Helpers ──────────────────────────────────────────────────────────

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

/** Best-effort audit write (house convention: failures never block). */
async function writeAudit(entry: {
  userId: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit — same convention as the CRM routes.
  }
}

function parseDataValues(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseStoredFilters(raw: string | null | undefined): RecordFilter[] | null {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as RecordFilter[]) : null;
  } catch {
    return null;
  }
}

/** Tenant-scoped object lookup. The scope filter is always applied. */
async function loadScopedObject(
  objectId: string,
  actor: WorkspaceActor
): Promise<SegmentResult<{ object: { id: string; apiName: string } }>> {
  const object = await db.customObject.findFirst({
    where: {
      id: objectId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    },
  });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  return {
    ok: true,
    object: { id: (object as { id: string }).id, apiName: (object as { apiName: string }).apiName },
  };
}

/**
 * Validate a filter list against the object's real field definitions
 * (F3 behavior: unknown fields and disallowed ops are rejected by name).
 */
async function validateSegmentFilters(
  objectId: string,
  filters: RecordFilter[]
): Promise<SegmentResult<{ filters: RecordFilter[] }>> {
  const fields = (await db.customObjectField.findMany({
    where: { objectId },
  })) as FieldRow[];
  const filterDefs: FilterableFieldDef[] = fields.map((f) => ({
    apiName: f.apiName,
    fieldType: f.fieldType,
  }));
  const built = buildRecordFilters(filterDefs, filters);
  if (!built.ok) {
    return {
      ok: false,
      error: built.error,
      code: built.code === 'invalid_input' ? 'invalid_input' : 'validation',
    };
  }
  return { ok: true, filters };
}

function validateSegmentName(name: string): { ok: true; name: string } | { ok: false; error: string } {
  const trimmed = (name ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Segment name is required (1-80 characters, trimmed).' };
  }
  if (trimmed.length > MAX_SEGMENT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Segment name must be at most ${MAX_SEGMENT_NAME_LENGTH} characters (trimmed).`,
    };
  }
  return { ok: true, name: trimmed };
}

/**
 * Resolve a segment within the caller's scope + visibility rule:
 * shared segments are visible to every member; personal segments only
 * to their creator (owners/admins may resolve any — they manage them).
 * Anything else is not_found (existence is never leaked).
 */
async function loadVisibleSegment(params: {
  objectId: string;
  segmentId: string;
  actor: WorkspaceActor;
}): Promise<SegmentResult<{ segment: SegmentRow }>> {
  const segment = (await db.customObjectSegment.findFirst({
    where: { id: params.segmentId, objectId: params.objectId },
  })) as SegmentRow | null;
  if (!segment) {
    return { ok: false, error: 'Segment not found for this object.', code: 'not_found' };
  }
  if (!segment.isShared && segment.createdBy !== params.actor.actorId && !isAdminRole(params.actor.actorRole)) {
    return { ok: false, error: 'Segment not found for this object.', code: 'not_found' };
  }
  return { ok: true, segment };
}

/** Write-permission rule: owner/admin any; member only own personal; viewer none. */
function assertSegmentWritePermission(
  segment: SegmentRow,
  actor: WorkspaceActor
): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (actor.actorRole === 'viewer') {
    return {
      ok: false,
      error: 'Viewers have read-only access to custom object segments.',
      code: 'forbidden',
    };
  }
  if (isAdminRole(actor.actorRole)) return { ok: true };
  if (segment.createdBy !== actor.actorId) {
    return {
      ok: false,
      error: 'Segments can only be modified by their creator or by workspace owners and admins.',
      code: 'forbidden',
    };
  }
  if (segment.isShared) {
    return {
      ok: false,
      error: 'This shared segment can only be modified by workspace owners and admins.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

function segmentWithParsedFilters(segment: SegmentRow): Record<string, unknown> {
  return {
    ...(segment as unknown as Record<string, unknown>),
    filters: parseStoredFilters(segment.filters) ?? [],
  };
}

// ── Segment lifecycle ───────────────────────────────────────────────

export async function createSegment(
  actor: WorkspaceActor,
  input: CreateSegmentInput
): Promise<SegmentResult<{ segment: Record<string, unknown> }>> {
  if (actor.actorRole === 'viewer') {
    return {
      ok: false,
      error: 'Viewers have read-only access to custom object segments.',
      code: 'forbidden',
    };
  }

  const loaded = await loadScopedObject(input.objectId, actor);
  if (!loaded.ok) return loaded;

  const name = validateSegmentName(input.name ?? '');
  if (!name.ok) return { ok: false, error: name.error, code: 'validation' };

  const isShared = input.isShared === true;
  if (isShared && !isAdminRole(actor.actorRole)) {
    return {
      ok: false,
      error: 'Shared segments can only be created by workspace owners and admins. Save it as a personal segment instead.',
      code: 'forbidden',
    };
  }

  let filters: RecordFilter[] = [];
  if (input.filters !== undefined && input.filters !== null) {
    if (!Array.isArray(input.filters)) {
      return {
        ok: false,
        error: 'Segment filters must be an array of { field, op, value } rows.',
        code: 'validation',
      };
    }
    const validated = await validateSegmentFilters(loaded.object.id, input.filters);
    if (!validated.ok) return validated;
    filters = validated.filters;
  }

  // Uniqueness per (objectId, createdBy, name) — the schema constraint.
  const existing = await db.customObjectSegment.findFirst({
    where: { objectId: loaded.object.id, createdBy: actor.actorId, name: name.name },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `You already have a segment named "${name.name}" on this object.`,
      code: 'conflict',
    };
  }

  const segment = await db.customObjectSegment.create({
    data: {
      objectId: loaded.object.id,
      name: name.name,
      filters: JSON.stringify(filters),
      isShared,
      createdBy: actor.actorId,
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_segment_created',
    resource: 'custom_object_segment',
    resourceId: (segment as { id: string }).id,
    details: {
      orgId: actor.scope.orgId,
      objectId: loaded.object.id,
      objectApiName: loaded.object.apiName,
      name: name.name,
      isShared,
      filterCount: filters.length,
    },
  });

  return { ok: true, segment: segmentWithParsedFilters(segment as SegmentRow) };
}

export async function updateSegment(
  actor: WorkspaceActor,
  input: UpdateSegmentInput
): Promise<SegmentResult<{ segment: Record<string, unknown> }>> {
  const loaded = await loadScopedObject(input.objectId, actor);
  if (!loaded.ok) return loaded;

  const existing = await loadVisibleSegment({
    objectId: loaded.object.id,
    segmentId: input.segmentId,
    actor,
  });
  if (!existing.ok) return existing;

  const permission = assertSegmentWritePermission(existing.segment, actor);
  if (!permission.ok) return permission;

  const data: Record<string, unknown> = {};

  if (input.name !== undefined) {
    const name = validateSegmentName(input.name);
    if (!name.ok) return { ok: false, error: name.error, code: 'validation' };
    if (name.name !== existing.segment.name) {
      // Uniqueness is per creator — the original owner keeps the slot.
      const clash = await db.customObjectSegment.findFirst({
        where: {
          objectId: loaded.object.id,
          createdBy: existing.segment.createdBy,
          name: name.name,
          id: { not: existing.segment.id },
        },
        select: { id: true },
      });
      if (clash) {
        return {
          ok: false,
          error: `A segment named "${name.name}" already exists on this object.`,
          code: 'conflict',
        };
      }
      data.name = name.name;
    }
  }

  if (input.isShared !== undefined) {
    if (typeof input.isShared !== 'boolean') {
      return { ok: false, error: 'isShared must be a boolean.', code: 'validation' };
    }
    if (input.isShared && !isAdminRole(actor.actorRole)) {
      return {
        ok: false,
        error: 'Sharing a segment is restricted to workspace owners and admins.',
        code: 'forbidden',
      };
    }
    data.isShared = input.isShared;
  }

  if (input.filters !== undefined) {
    if (input.filters === null) {
      data.filters = '[]';
    } else {
      if (!Array.isArray(input.filters)) {
        return {
          ok: false,
          error: 'Segment filters must be an array of { field, op, value } rows.',
          code: 'validation',
        };
      }
      const validated = await validateSegmentFilters(loaded.object.id, input.filters);
      if (!validated.ok) return validated;
      data.filters = JSON.stringify(validated.filters);
    }
  }

  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }

  const segment = await db.customObjectSegment.update({
    where: { id: existing.segment.id },
    data,
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_segment_updated',
    resource: 'custom_object_segment',
    resourceId: existing.segment.id,
    details: {
      orgId: actor.scope.orgId,
      objectId: loaded.object.id,
      objectApiName: loaded.object.apiName,
      name: existing.segment.name,
      changed: Object.keys(data),
    },
  });

  return { ok: true, segment: segmentWithParsedFilters(segment as SegmentRow) };
}

export async function deleteSegment(
  actor: WorkspaceActor,
  input: { objectId: string; segmentId: string }
): Promise<SegmentResult<{ deleted: true }>> {
  const loaded = await loadScopedObject(input.objectId, actor);
  if (!loaded.ok) return loaded;

  const existing = await loadVisibleSegment({
    objectId: loaded.object.id,
    segmentId: input.segmentId,
    actor,
  });
  if (!existing.ok) return existing;

  const permission = assertSegmentWritePermission(existing.segment, actor);
  if (!permission.ok) return permission;

  await db.customObjectSegment.delete({ where: { id: existing.segment.id } });

  await writeAudit({
    userId: actor.actorId,
    action: 'custom_object_segment_deleted',
    resource: 'custom_object_segment',
    resourceId: existing.segment.id,
    details: {
      orgId: actor.scope.orgId,
      objectId: loaded.object.id,
      objectApiName: loaded.object.apiName,
      name: existing.segment.name,
      isShared: existing.segment.isShared,
    },
  });

  return { ok: true, deleted: true };
}

export async function getSegment(
  actor: WorkspaceActor,
  input: { objectId: string; segmentId: string }
): Promise<SegmentResult<{ segment: Record<string, unknown> }>> {
  const loaded = await loadScopedObject(input.objectId, actor);
  if (!loaded.ok) return loaded;

  const existing = await loadVisibleSegment({
    objectId: loaded.object.id,
    segmentId: input.segmentId,
    actor,
  });
  if (!existing.ok) return existing;

  return { ok: true, segment: segmentWithParsedFilters(existing.segment) };
}

/**
 * Segments visible to the caller: the workspace's SHARED segments plus
 * the caller's own personal ones. Readable by every workspace role.
 */
export async function listSegments(
  actor: WorkspaceActor,
  objectId: string
): Promise<SegmentResult<{ segments: Array<Record<string, unknown>> }>> {
  const loaded = await loadScopedObject(objectId, actor);
  if (!loaded.ok) return loaded;

  const rows = (await db.customObjectSegment.findMany({
    where: {
      objectId: loaded.object.id,
      OR: [{ isShared: true }, { createdBy: actor.actorId }],
    },
    orderBy: { createdAt: 'asc' },
  })) as SegmentRow[];

  return { ok: true, segments: rows.map(segmentWithParsedFilters) };
}

/**
 * COUNT ONLY. Loads the object + fields, rebuilds the F3 predicate and
 * counts matching records through the same bounded-scan shape as
 * listRecords (cap MAX_FILTER_SCAN = 10,000; beyond that the count is
 * refused honestly with too_large rather than guessed). The response
 * contains ONLY { count, filterDefinition, computedAt } — no record
 * lists, no messaging affordances.
 */
export async function previewSegmentCount(
  actor: WorkspaceActor,
  input: { objectId: string; segmentId: string }
): Promise<
  SegmentResult<{ count: number; filterDefinition: RecordFilter[]; computedAt: string }>
> {
  const loaded = await loadScopedObject(input.objectId, actor);
  if (!loaded.ok) return loaded;

  const existing = await loadVisibleSegment({
    objectId: loaded.object.id,
    segmentId: input.segmentId,
    actor,
  });
  if (!existing.ok) return existing;

  const filters = parseStoredFilters(existing.segment.filters);
  if (filters === null) {
    return {
      ok: false,
      error: 'The stored segment filters are malformed — the count is not computed rather than guessed.',
      code: 'validation',
    };
  }

  let predicate: ((dataValues: Record<string, unknown>) => boolean) | null = null;
  if (filters.length > 0) {
    // Revalidate the stored definition against the object's CURRENT
    // fields (a field may have been removed since it was saved).
    const fields = (await db.customObjectField.findMany({
      where: { objectId: loaded.object.id },
    })) as FieldRow[];
    const filterDefs: FilterableFieldDef[] = fields.map((f) => ({
      apiName: f.apiName,
      fieldType: f.fieldType,
    }));
    const built = buildRecordFilters(filterDefs, filters);
    if (!built.ok) {
      return {
        ok: false,
        error: built.error,
        code: built.code === 'invalid_input' ? 'invalid_input' : 'validation',
      };
    }
    predicate = built.predicate;
  }

  const scopeWhere = {
    objectId: loaded.object.id,
    ...(actor.scope.orgId ? { orgId: actor.scope.orgId } : { userId: actor.scope.userId }),
  };

  let count: number;
  if (!predicate) {
    // No filters: a plain scoped count is bounded by construction.
    count = await db.customObjectRecord.count({ where: scopeWhere });
  } else {
    // Filtered: bounded in-memory scan over ONE object's records — the
    // same contract as listRecords. Refuse past the cap, never guess.
    const rows = await db.customObjectRecord.findMany({
      where: scopeWhere,
      orderBy: { createdAt: 'asc' },
      take: MAX_FILTER_SCAN + 1,
    });
    if (rows.length > MAX_FILTER_SCAN) {
      return {
        ok: false,
        error: `This object has more than ${MAX_FILTER_SCAN} records — segment preview counting is capped at ${MAX_FILTER_SCAN} to stay bounded. The count is not computed rather than guessed.`,
        code: 'too_large',
      };
    }
    count = rows.filter((row) => predicate!(parseDataValues((row as { dataValues?: string }).dataValues)))
      .length;
  }

  return {
    ok: true,
    count,
    filterDefinition: filters,
    computedAt: new Date().toISOString(),
  };
}
