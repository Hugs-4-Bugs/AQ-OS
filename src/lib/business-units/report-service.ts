// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Report Service (NEW-11 S5, issue #255)
//
// Saved rollup definitions over custom objects + the ACCESS-BOUNDED
// rollup computation (computeUnitRollup).
//
// HONEST boundaries:
// - Report DDL (create/update/delete) is OWNER/ADMIN-ONLY; reads are
//   available to workspace members. The GUARDED surface is the
//   computation: a unit rollup is visible to that unit's members and
//   to owners/admins ONLY; the workspace-wide rollup (unitId null)
//   is owner/admin ONLY.
// - Computation is an on-demand BOUNDED IN-MEMORY SCAN (10,000
//   records) — no pre-aggregation tables. Beyond the cap the service
//   refuses honestly instead of silently truncating.
// - Aggregations are computed over the object's own fields only:
//   NO cross-object joins in v1 (documented product limitation).
//   sum/avg need a NUMBER field (null on no data — no zero-division);
//   breakdown needs a SELECT or MULTISELECT field (multiselect counts
//   each selected option); count always works.
// - Deletion is not in the spec's audit catalog and is therefore not
//   audited here (the report rows themselves are the record).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  buildRecordFilters,
  type RecordFilter,
  type FilterableFieldDef,
} from '@/lib/custom-objects/query';

// ── Vocabulary ──────────────────────────────────────────────────────

export const REPORT_AGGREGATIONS = ['count', 'sum', 'avg', 'breakdown'] as const;
export type ReportAggregation = (typeof REPORT_AGGREGATIONS)[number];

export const MAX_REPORT_NAME_LENGTH = 100;
/** Bounded in-memory scan for rollup computation. */
export const MAX_ROLLUP_SCAN = 10_000;

export type ReportResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large';

export type ReportResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: ReportResultCode };

// ── Types ───────────────────────────────────────────────────────────

/** The saved `definition` JSON shape (name lives on its own column). */
export interface ReportDefinition {
  objectId: string;
  aggregation: ReportAggregation;
  field?: string | null;
  filters?: RecordFilter[];
}

export interface ReportActor {
  scope: { userId: string; orgId: string | null };
  actorId: string;
  actorRole: string;
}

interface LoadedFieldDef {
  apiName: string;
  fieldType: string;
}

// ── Helpers ─────────────────────────────────────────────────────────

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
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

function assertReportAdmin(actor: ReportActor): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (actor.scope.orgId) {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Custom object reports can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (actor.actorId !== actor.scope.userId) {
    return {
      ok: false,
      error: 'Personal reports can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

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
    // Best-effort audit (house convention).
  }
}

/** Tenant-scoped object + field defs load (record-service pattern). */
async function loadObjectWithFields(params: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}): Promise<
  | { ok: true; object: Record<string, unknown> & { id: string }; fields: LoadedFieldDef[] }
  | { ok: false; error: string; code: ReportResultCode }
> {
  const object = await db.customObject.findFirst({
    where: { id: params.objectId, userId: params.userId, orgId: params.orgId ?? null },
  });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const fieldRows = await db.customObjectField.findMany({
    where: { objectId: (object as { id: string }).id },
    orderBy: { createdAt: 'asc' },
  });
  const fields = fieldRows.map((row) => {
    const field = row as Record<string, unknown>;
    return { apiName: field.apiName as string, fieldType: field.fieldType as string };
  });
  return {
    ok: true,
    object: object as Record<string, unknown> & { id: string },
    fields,
  };
}

/**
 * Validate a report definition against an object's field defs:
 * - aggregation in {count,sum,avg,breakdown};
 * - sum/avg REQUIRE a number field; breakdown REQUIRES a
 *   select/multiselect field; count takes no field (one given must
 *   still exist);
 * - filters use the F3 filter vocabulary (buildRecordFilters) —
 *   unknown fields/ops are rejected.
 */
export function validateReportDefinition(
  fields: LoadedFieldDef[],
  definition: unknown
): { ok: true; definition: ReportDefinition } | { ok: false; error: string } {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    return { ok: false, error: 'Report definition must be an object.' };
  }
  const raw = definition as Record<string, unknown>;
  if (typeof raw.objectId !== 'string' || raw.objectId.trim() === '') {
    return { ok: false, error: 'Report definition needs an objectId.' };
  }
  const aggregation = raw.aggregation;
  if (!REPORT_AGGREGATIONS.includes(aggregation as ReportAggregation)) {
    return {
      ok: false,
      error: `aggregation must be one of: ${REPORT_AGGREGATIONS.join(', ')}.`,
    };
  }

  const byName = new Map(fields.map((f) => [f.apiName, f]));
  const field = raw.field === undefined || raw.field === null ? null : raw.field;
  if (field !== null && typeof field !== 'string') {
    return { ok: false, error: 'field must be a string.' };
  }

  if (aggregation === 'sum' || aggregation === 'avg') {
    if (!field) {
      return { ok: false, error: `aggregation "${aggregation}" requires a field.` };
    }
    const fieldDef = byName.get(field);
    if (!fieldDef) {
      return { ok: false, error: `Unknown field "${field}". It must be a defined field of this object.` };
    }
    if (fieldDef.fieldType !== 'number') {
      return {
        ok: false,
        error: `aggregation "${aggregation}" requires a number field — "${field}" is ${fieldDef.fieldType}.`,
      };
    }
  }
  if (aggregation === 'breakdown') {
    if (!field) {
      return { ok: false, error: 'aggregation "breakdown" requires a field.' };
    }
    const fieldDef = byName.get(field);
    if (!fieldDef) {
      return { ok: false, error: `Unknown field "${field}". It must be a defined field of this object.` };
    }
    if (fieldDef.fieldType !== 'select' && fieldDef.fieldType !== 'multiselect') {
      return {
        ok: false,
        error: `aggregation "breakdown" requires a select or multiselect field — "${field}" is ${fieldDef.fieldType}.`,
      };
    }
  }
  if (aggregation === 'count' && field) {
    if (!byName.has(field)) {
      return { ok: false, error: `Unknown field "${field}". It must be a defined field of this object.` };
    }
  }

  if (raw.filters !== undefined && raw.filters !== null) {
    if (!Array.isArray(raw.filters)) {
      return { ok: false, error: 'filters must be an array of { field, op, value } rows.' };
    }
    const built = buildRecordFilters(
      fields.map((f) => ({ apiName: f.apiName, fieldType: f.fieldType })),
      raw.filters as RecordFilter[]
    );
    if (!built.ok) {
      return { ok: false, error: `Invalid filters: ${built.error}` };
    }
  }

  return {
    ok: true,
    definition: {
      objectId: raw.objectId,
      aggregation: aggregation as ReportAggregation,
      field,
      filters: Array.isArray(raw.filters) ? (raw.filters as RecordFilter[]) : undefined,
    },
  };
}

/** Quick pre-check so a malformed definition fails with a clear error. */
function requireDefinitionObjectId(definition: unknown): { ok: true; objectId: string } | { ok: false; error: string } {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    return { ok: false, error: 'Report definition must be an object.' };
  }
  const objectId = (definition as { objectId?: unknown }).objectId;
  if (typeof objectId !== 'string' || objectId.trim() === '') {
    return { ok: false, error: 'Report definition needs an objectId.' };
  }
  return { ok: true, objectId };
}

/** Tenant-scoped report load. */
function loadReport(reportId: string, userId: string, orgId: string | null) {
  return db.customObjectReport.findFirst({
    where: { id: reportId, userId, orgId },
  });
}

// ── Report DDL ─────────────────────────────────────────────────────

export async function createReport(input: {
  actor: ReportActor;
  name: string;
  unitId?: string | null;
  definition: unknown;
  isShared?: boolean;
}): Promise<ReportResult<{ report: Record<string, unknown> }>> {
  const gate = assertReportAdmin(input.actor);
  if (!gate.ok) return gate;

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > MAX_REPORT_NAME_LENGTH) {
    return {
      ok: false,
      error: `Report name must be 1-${MAX_REPORT_NAME_LENGTH} characters.`,
      code: 'validation',
    };
  }

  const precheck = requireDefinitionObjectId(input.definition);
  if (!precheck.ok) {
    return { ok: false, error: precheck.error, code: 'validation' };
  }
  const loaded = await loadObjectWithFields({
    objectId: precheck.objectId,
    userId: input.actor.scope.userId,
    orgId: input.actor.scope.orgId,
  });
  if (!loaded.ok) return loaded;

  const validated = validateReportDefinition(loaded.fields, input.definition);
  if (!validated.ok) {
    return { ok: false, error: validated.error, code: 'validation' };
  }

  let unitId: string | null = null;
  if (input.unitId !== undefined && input.unitId !== null && input.unitId !== '') {
    if (!input.actor.scope.orgId) {
      return {
        ok: false,
        error: 'business units are a workspace capability — a personal report cannot be unit-scoped',
        code: 'validation',
      };
    }
    const unit = await db.businessUnit.findFirst({
      where: { id: input.unitId, orgId: input.actor.scope.orgId },
      select: { id: true },
    });
    if (!unit) {
      return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
    }
    unitId = input.unitId;
  }

  const isShared = input.isShared === true;
  const report = await db.customObjectReport.create({
    data: {
      userId: input.actor.scope.userId,
      orgId: input.actor.scope.orgId,
      unitId,
      objectId: loaded.object.id,
      name,
      definition: JSON.stringify({
        objectId: validated.definition.objectId,
        aggregation: validated.definition.aggregation,
        field: validated.definition.field ?? null,
        filters: validated.definition.filters ?? [],
      }),
      isShared,
      createdBy: input.actor.actorId,
    },
  });

  await writeAudit({
    userId: input.actor.actorId,
    action: 'custom_object_report_created',
    resource: 'custom_object_report',
    resourceId: (report as { id: string }).id,
    details: {
      name,
      objectId: loaded.object.id,
      aggregation: validated.definition.aggregation,
      field: validated.definition.field ?? null,
      unitId,
      orgId: input.actor.scope.orgId,
    },
  });
  if (isShared) {
    await writeAudit({
      userId: input.actor.actorId,
      action: 'custom_object_report_shared',
      resource: 'custom_object_report',
      resourceId: (report as { id: string }).id,
      details: { name, sharedAtCreation: true },
    });
  }

  return { ok: true, report: report as Record<string, unknown> };
}

export async function getReport(input: {
  reportId: string;
  actor: ReportActor;
}): Promise<ReportResult<{ report: Record<string, unknown>; definition: ReportDefinition }>> {
  const report = await loadReport(input.reportId, input.actor.scope.userId, input.actor.scope.orgId);
  if (!report) {
    return { ok: false, error: 'Report not found in this workspace.', code: 'not_found' };
  }
  return {
    ok: true,
    report: report as Record<string, unknown>,
    definition: parseJsonObject((report as { definition?: string }).definition) as unknown as ReportDefinition,
  };
}

export async function listReports(input: {
  actor: ReportActor;
  objectId?: string;
}): Promise<ReportResult<{ reports: Record<string, unknown>[] }>> {
  const where: Record<string, unknown> = {
    userId: input.actor.scope.userId,
    orgId: input.actor.scope.orgId,
  };
  if (input.objectId) where.objectId = input.objectId;
  const reports = await db.customObjectReport.findMany({
    where,
    orderBy: { createdAt: 'desc' },
  });
  return {
    ok: true,
    reports: reports.map((r) => ({
      ...(r as Record<string, unknown>),
      definition: parseJsonObject((r as { definition?: string }).definition),
    })),
  };
}

export async function updateReport(input: {
  reportId: string;
  actor: ReportActor;
  name?: string;
  unitId?: string | null;
  definition?: unknown;
  isShared?: boolean;
}): Promise<ReportResult<{ report: Record<string, unknown>; sharedNow: boolean }>> {
  const gate = assertReportAdmin(input.actor);
  if (!gate.ok) return gate;

  const existing = await loadReport(input.reportId, input.actor.scope.userId, input.actor.scope.orgId);
  if (!existing) {
    return { ok: false, error: 'Report not found in this workspace.', code: 'not_found' };
  }
  const current = existing as {
    id: string;
    name: string;
    isShared: boolean;
    unitId: string | null;
    definition: string;
  };

  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > MAX_REPORT_NAME_LENGTH) {
      return {
        ok: false,
        error: `Report name must be 1-${MAX_REPORT_NAME_LENGTH} characters.`,
        code: 'validation',
      };
    }
    data.name = name;
  }

  if (input.unitId !== undefined) {
    if (input.unitId === null || input.unitId === '') {
      data.unitId = null;
    } else {
      if (!input.actor.scope.orgId) {
        return {
          ok: false,
          error: 'business units are a workspace capability — a personal report cannot be unit-scoped',
          code: 'validation',
        };
      }
      const unit = await db.businessUnit.findFirst({
        where: { id: input.unitId, orgId: input.actor.scope.orgId },
        select: { id: true },
      });
      if (!unit) {
        return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
      }
      data.unitId = input.unitId;
    }
  }

  if (input.definition !== undefined) {
    // Re-validate against the (possibly new) object + its fields.
    const precheck = requireDefinitionObjectId(input.definition);
    if (!precheck.ok) {
      return { ok: false, error: precheck.error, code: 'validation' };
    }
    const loaded = await loadObjectWithFields({
      objectId: precheck.objectId,
      userId: input.actor.scope.userId,
      orgId: input.actor.scope.orgId,
    });
    if (!loaded.ok) return loaded;
    const validated = validateReportDefinition(loaded.fields, input.definition);
    if (!validated.ok) {
      return { ok: false, error: validated.error, code: 'validation' };
    }
    data.objectId = loaded.object.id;
    data.definition = JSON.stringify({
      objectId: validated.definition.objectId,
      aggregation: validated.definition.aggregation,
      field: validated.definition.field ?? null,
      filters: validated.definition.filters ?? [],
    });
  }

  let sharedNow = false;
  if (input.isShared !== undefined) {
    data.isShared = input.isShared === true;
    if (data.isShared === true && current.isShared !== true) {
      sharedNow = true;
    }
  }

  if (Object.keys(data).length === 0) {
    return { ok: true, report: existing as Record<string, unknown>, sharedNow };
  }

  const updated = await db.customObjectReport.update({
    where: { id: current.id },
    data,
  });

  if (sharedNow) {
    await writeAudit({
      userId: input.actor.actorId,
      action: 'custom_object_report_shared',
      resource: 'custom_object_report',
      resourceId: current.id,
      details: { name: (data.name as string) ?? current.name },
    });
  }

  return { ok: true, report: updated as Record<string, unknown>, sharedNow };
}

export async function deleteReport(input: {
  reportId: string;
  actor: ReportActor;
}): Promise<ReportResult<{ deleted: true }>> {
  const gate = assertReportAdmin(input.actor);
  if (!gate.ok) return gate;

  const existing = await loadReport(input.reportId, input.actor.scope.userId, input.actor.scope.orgId);
  if (!existing) {
    return { ok: false, error: 'Report not found in this workspace.', code: 'not_found' };
  }
  await db.customObjectReport.delete({ where: { id: (existing as { id: string }).id } });
  // Deletion is not in the spec's audit catalog — see the header.
  return { ok: true, deleted: true };
}

// ── Rollup computation (access-boundary) ────────────────────────────

/**
 * computeUnitRollup — the ACCESS-BOUNDED computation:
 * - unitId set: visible to that unit's members + owner/admin. A
 *   member of unit A asking for unit B is FORBIDDEN; a non-member
 *   viewer is FORBIDDEN. Records are limited to createdBy ∈ unit
 *   member ids (on top of the tenant scope).
 * - unitId null (workspace-wide): owner/admin ONLY.
 *
 * Computation is a bounded in-memory scan (≤ 10,000 records) over
 * the object's own fields — NO cross-object joins in v1. count is
 * always returned; sum/avg return null on no numeric data (no
 * zero-division); breakdown counts select options (multiselect counts
 * each selected option).
 */
export async function computeUnitRollup(
  unitId: string | null,
  objectId: string,
  definition: unknown,
  actor: ReportActor
): Promise<ReportResult<{ rollup: Record<string, unknown> }>> {
  const scope = actor.scope;

  let unitMemberIds: string[] | null = null;

  if (unitId) {
    if (!scope.orgId) {
      return {
        ok: false,
        error: 'business units are a workspace capability — there are no unit rollups in personal scope',
        code: 'validation',
      };
    }
    // Unit must exist in THIS workspace (cross-tenant → not_found).
    const unit = await db.businessUnit.findFirst({
      where: { id: unitId, orgId: scope.orgId, userId: scope.userId },
      select: { id: true },
    });
    if (!unit) {
      return { ok: false, error: 'Business unit not found in this workspace.', code: 'not_found' };
    }
    // ACCESS BOUNDARY: owner/admin OR a member of THIS unit.
    const isAdmin = actor.actorRole === 'owner' || actor.actorRole === 'admin';
    if (!isAdmin) {
      const membership = await db.businessUnitMember.findFirst({
        where: { unitId, userId: actor.actorId },
        select: { id: true },
      });
      if (!membership) {
        return {
          ok: false,
          error: 'Unit rollups are visible to that unit\'s members and to workspace owners/admins only.',
          code: 'forbidden',
        };
      }
    }
    const members = await db.businessUnitMember.findMany({
      where: { unitId },
      select: { userId: true },
    });
    unitMemberIds = members.map((m) => (m as { userId: string }).userId);
  } else {
    // Workspace-wide rollup: owner/admin only.
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Workspace-wide rollups are available to owners and admins only. Unit members can compute their own unit\'s rollup.',
        code: 'forbidden',
      };
    }
  }

  const loaded = await loadObjectWithFields({ objectId, userId: scope.userId, orgId: scope.orgId });
  if (!loaded.ok) return loaded;

  const validated = validateReportDefinition(loaded.fields, {
    ...(typeof definition === 'object' && definition !== null ? definition : {}),
    objectId,
  });
  if (!validated.ok) {
    return { ok: false, error: validated.error, code: 'validation' };
  }
  const { aggregation, field, filters } = validated.definition;

  let predicate: ((dataValues: Record<string, unknown>) => boolean) | null = null;
  if (filters && filters.length > 0) {
    const built = buildRecordFilters(
      loaded.fields.map((f) => ({ apiName: f.apiName, fieldType: f.fieldType })),
      filters
    );
    if (!built.ok) {
      return {
        ok: false,
        error: `Invalid filters: ${built.error}`,
        code: built.code === 'invalid_input' ? 'invalid_input' : 'validation',
      };
    }
    predicate = built.predicate;
  }

  // Tenant scope + (unit rollups) createdBy ∈ unit member ids.
  const where: Record<string, unknown> = {
    objectId,
    ...(scope.orgId ? { orgId: scope.orgId } : { userId: scope.userId }),
  };
  if (unitMemberIds) {
    where.createdBy = { in: unitMemberIds };
  }

  const rows = await db.customObjectRecord.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    take: MAX_ROLLUP_SCAN + 1,
  });
  if (rows.length > MAX_ROLLUP_SCAN) {
    return {
      ok: false,
      error: `Rollup computation is capped at ${MAX_ROLLUP_SCAN} records (bounded in-memory scan) — this object exceeds the cap.`,
      code: 'too_large',
    };
  }

  const records = rows
    .map((row) => parseJsonObject((row as { dataValues?: string }).dataValues))
    .filter((values) => (predicate ? predicate(values) : true));

  const rollup: Record<string, unknown> = {
    unitId,
    objectId,
    aggregation,
    field: field ?? null,
    count: records.length,
    unitMemberCount: unitMemberIds ? unitMemberIds.length : null,
    scannedRecords: rows.length,
    boundedScanLimit: MAX_ROLLUP_SCAN,
    note: 'no cross-object joins in v1 — aggregation runs over this object\'s fields only',
  };

  if (aggregation === 'sum' || aggregation === 'avg') {
    const values = records
      .map((values) => values[field as string])
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const sum = values.length > 0 ? values.reduce((acc, v) => acc + v, 0) : null;
    rollup.sum = sum;
    rollup.numericCount = values.length;
    // Zero-division is impossible: no numeric data → null, never 0.
    rollup.avg = values.length > 0 ? sum! / values.length : null;
  }

  if (aggregation === 'breakdown') {
    const counts = new Map<string, number>();
    for (const values of records) {
      const value = values[field as string];
      if (Array.isArray(value)) {
        // multiselect: each selected option counts.
        for (const option of value) {
          if (typeof option === 'string') {
            counts.set(option, (counts.get(option) ?? 0) + 1);
          }
        }
      } else if (typeof value === 'string') {
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      // Records without the field are simply not counted.
    }
    rollup.breakdown = Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]));
  }

  return { ok: true, rollup };
}
