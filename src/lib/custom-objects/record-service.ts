// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Record Service (NEW-11, issue #217)
//
// Record lifecycle over admin-defined custom objects, with REAL
// permission enforcement:
// - READ: all workspace members (read-all by design — custom object
//   records are team data, consistent with how core CRM records are
//   readable across the workspace).
// - WRITE: members write ONLY their own records (createdBy = actor);
//   a member cannot update or delete another member's record.
//   Owners/admins can write any record. Viewers are read-only.
// - Every dataValue is validated against the object's field
//   definitions (unknown keys rejected, required fields enforced,
//   per-type checks, per-field validation {min,max,pattern} rules).
// - Tenant scope (userId/orgId) is applied on every query.
// - Filtering uses the safe in-memory predicate builder (query.ts);
//   no raw SQL is ever built from record data.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  buildRecordFilters,
  type RecordFilter,
  type FilterableFieldDef,
} from '@/lib/custom-objects/query';

// ── Vocabulary ──────────────────────────────────────────────────────

export const MAX_RECORD_LIST_LIMIT = 100;
export const DEFAULT_RECORD_LIST_LIMIT = 20;
/**
 * Bounded scan for filtered listing: when filters are present, at most
 * this many records of ONE object are loaded and filtered in memory
 * (see the query.ts bounded-scan contract). Beyond it, the service
 * refuses with an honest error instead of silently truncating.
 */
export const MAX_FILTER_SCAN = 10_000;

export type RecordResultCode =
  | 'validation'
  | 'not_found'
  | 'forbidden'
  | 'invalid_input'
  | 'too_large';

export type RecordResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: RecordResultCode };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const MAX_TEXT_VALUE_LENGTH = 10_000;

// ── Types ───────────────────────────────────────────────────────────

export interface FieldDef {
  apiName: string;
  label: string;
  fieldType: string;
  options: string;
  isRequired: boolean;
  validation: string;
}

export interface CreateRecordInput {
  objectId: string;
  /** Workspace scope owner id (org owner for enterprise, the user for personal). */
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  dataValues: Record<string, unknown>;
}

export interface UpdateRecordInput {
  objectId: string;
  recordId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  dataValues: Record<string, unknown>;
}

export interface ListRecordsInput {
  objectId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  filters?: RecordFilter[];
  sortBy?: string;
  sortDir?: string;
  limit?: number | string;
  offset?: number | string;
}

// ── Helpers ──────────────────────────────────────────────────────────

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin';
}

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

function parseOptionsList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

function parseValidationRule(raw: string | null | undefined): {
  min?: unknown;
  max?: unknown;
  pattern?: string;
} {
  const parsed = parseJsonObject(raw);
  return {
    min: parsed.min,
    max: parsed.max,
    pattern: typeof parsed.pattern === 'string' ? parsed.pattern : undefined,
  };
}

/** A value counts as "present" unless it is empty in an honest sense. */
function isPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

type Normalized = { ok: true; value: unknown } | { ok: false; error: string };

/** Validate + normalize ONE value against its field definition. */
function validateFieldValue(field: FieldDef, value: unknown): Normalized {
  switch (field.fieldType) {
    case 'text': {
      if (typeof value !== 'string') return { ok: false, error: `Field "${field.apiName}" (text) must be a string.` };
      if (value.length > MAX_TEXT_VALUE_LENGTH) {
        return { ok: false, error: `Field "${field.apiName}" must be at most ${MAX_TEXT_VALUE_LENGTH} characters.` };
      }
      return { ok: true, value };
    }
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        return { ok: false, error: `Field "${field.apiName}" must be a finite number.` };
      }
      return { ok: true, value: n };
    }
    case 'date': {
      if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value.trim())) {
        return { ok: false, error: `Field "${field.apiName}" must be an ISO date string (YYYY-MM-DD or full ISO 8601).` };
      }
      return { ok: true, value: value.trim() };
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, value };
      if (value === 'true') return { ok: true, value: true };
      if (value === 'false') return { ok: true, value: false };
      return { ok: false, error: `Field "${field.apiName}" must be a boolean.` };
    }
    case 'email': {
      if (typeof value !== 'string') return { ok: false, error: `Field "${field.apiName}" must be a string.` };
      const trimmed = value.trim();
      if (!EMAIL_REGEX.test(trimmed)) {
        return { ok: false, error: `Field "${field.apiName}" must be a valid email address.` };
      }
      return { ok: true, value: trimmed };
    }
    case 'url': {
      if (typeof value !== 'string') return { ok: false, error: `Field "${field.apiName}" must be a string.` };
      const trimmed = value.trim();
      if (!/^https?:\/\/\S+$/.test(trimmed)) {
        return { ok: false, error: `Field "${field.apiName}" must start with http:// or https://.` };
      }
      return { ok: true, value: trimmed };
    }
    case 'select': {
      if (typeof value !== 'string') return { ok: false, error: `Field "${field.apiName}" must be a string option.` };
      const options = parseOptionsList(field.options);
      if (!options.includes(value)) {
        return { ok: false, error: `Field "${field.apiName}": "${value}" is not one of the defined options [${options.join(', ')}].` };
      }
      return { ok: true, value };
    }
    case 'multiselect': {
      let list: unknown = value;
      if (typeof value === 'string' && value.trim().startsWith('[')) {
        try {
          list = JSON.parse(value);
        } catch {
          return { ok: false, error: `Field "${field.apiName}" must be an array of option strings.` };
        }
      }
      if (!Array.isArray(list) || list.some((v) => typeof v !== 'string')) {
        return { ok: false, error: `Field "${field.apiName}" must be an array of option strings.` };
      }
      const options = parseOptionsList(field.options);
      const values = list as string[];
      if (values.some((v) => !options.includes(v))) {
        return { ok: false, error: `Field "${field.apiName}": every selected value must be a defined option [${options.join(', ')}].` };
      }
      return { ok: true, value: values };
    }
    default:
      return { ok: false, error: `Field "${field.apiName}" has unsupported type "${field.fieldType}".` };
  }
}

function enforceValidationRule(field: FieldDef, value: unknown): string | null {
  if (!isPresent(value)) return null;
  const rule = parseValidationRule(field.validation);
  if (rule.min === undefined && rule.max === undefined && rule.pattern === undefined) return null;

  if (field.fieldType === 'number') {
    const n = typeof value === 'number' ? value : Number(value);
    if (rule.min !== undefined && Number.isFinite(Number(rule.min)) && n < Number(rule.min)) {
      return `Field "${field.apiName}" must be >= ${rule.min}.`;
    }
    if (rule.max !== undefined && Number.isFinite(Number(rule.max)) && n > Number(rule.max)) {
      return `Field "${field.apiName}" must be <= ${rule.max}.`;
    }
    return null;
  }
  if (field.fieldType === 'date') {
    const d = String(value);
    if (rule.min !== undefined && typeof rule.min === 'string' && d < rule.min) {
      return `Field "${field.apiName}" must be on or after ${rule.min}.`;
    }
    if (rule.max !== undefined && typeof rule.max === 'string' && d > rule.max) {
      return `Field "${field.apiName}" must be on or before ${rule.max}.`;
    }
    return null;
  }
  // text / email / url: min/max are length bounds; pattern must match.
  const s = String(value);
  if (rule.min !== undefined && Number.isInteger(Number(rule.min)) && s.length < Number(rule.min)) {
    return `Field "${field.apiName}" must be at least ${rule.min} characters.`;
  }
  if (rule.max !== undefined && Number.isInteger(Number(rule.max)) && s.length > Number(rule.max)) {
    return `Field "${field.apiName}" must be at most ${rule.max} characters.`;
  }
  if (rule.pattern !== undefined) {
    try {
      if (!new RegExp(rule.pattern).test(s)) {
        return `Field "${field.apiName}" does not match the required pattern.`;
      }
    } catch {
      return `Field "${field.apiName}" has an invalid stored validation pattern.`;
    }
  }
  return null;
}

/**
 * Validate a FULL dataValues map (already merged with existing values
 * for updates) against the object's field definitions:
 * - unknown keys rejected;
 * - required fields must be present;
 * - every value type-checked per fieldType;
 * - {min,max,pattern} rules enforced.
 */
export function validateRecordValues(
  fields: FieldDef[],
  input: Record<string, unknown>
): { ok: true; normalized: Record<string, unknown> } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'dataValues must be an object.' };
  }
  const byName = new Map(fields.map((f) => [f.apiName, f]));

  for (const key of Object.keys(input)) {
    if (!byName.has(key)) {
      return {
        ok: false,
        error: `Unknown field "${key}". Defined fields: ${fields.map((f) => f.apiName).join(', ') || '(none)'}.`,
      };
    }
  }

  const normalized: Record<string, unknown> = {};
  for (const field of fields) {
    const provided = isPresent(input[field.apiName]);
    if (field.isRequired && !provided) {
      return { ok: false, error: `Field "${field.apiName}" is required.` };
    }
    if (!provided) continue; // optional and missing → omitted from storage
    const value = input[field.apiName];
    const validated = validateFieldValue(field, value);
    if (!validated.ok) return { ok: false, error: validated.error };
    const ruleError = enforceValidationRule(field, validated.value);
    if (ruleError) return { ok: false, error: ruleError };
    normalized[field.apiName] = validated.value;
  }
  return { ok: true, normalized };
}

/** Tenant-scoped object + field defs load used by every record op. */
async function loadObjectWithFields(params: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}): Promise<RecordResult<{ object: Record<string, unknown> & { id: string; isActive: boolean; apiName: string }; fields: FieldDef[] }>> {
  const object = await db.customObject.findFirst({
    where: {
      id: params.objectId,
      userId: params.userId,
      orgId: params.orgId ?? null,
    },
  });
  if (!object) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const rawFields = await db.customObjectField.findMany({
    where: { objectId: (object as { id: string }).id },
    orderBy: { createdAt: 'asc' },
  });
  const fields: FieldDef[] = rawFields.map((f) => ({
    apiName: (f as { apiName: string }).apiName,
    label: (f as { label: string }).label,
    fieldType: (f as { fieldType: string }).fieldType,
    options: (f as { options: string }).options ?? '[]',
    isRequired: (f as { isRequired: boolean }).isRequired ?? false,
    validation: (f as { validation: string }).validation ?? '{}',
  }));
  return {
    ok: true,
    object: object as Record<string, unknown> & { id: string; isActive: boolean; apiName: string },
    fields,
  };
}

/** Record-scope filter: org scope → orgId, personal scope → userId. */
function recordScope(userId: string, orgId?: string | null): Record<string, unknown> {
  return orgId ? { orgId } : { userId };
}

function assertWritableRole(actorRole: string): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (actorRole === 'viewer') {
    return {
      ok: false,
      error: 'Viewers have read-only access to custom object records.',
      code: 'forbidden',
    };
  }
  if (actorRole !== 'owner' && actorRole !== 'admin' && actorRole !== 'member') {
    return {
      ok: false,
      error: `Role "${actorRole}" cannot write custom object records.`,
      code: 'forbidden',
    };
  }
  return { ok: true };
}

function assertRecordWritePermission(
  record: { createdBy?: string | null; userId: string },
  actorId: string,
  actorRole: string
): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (isAdminRole(actorRole)) return { ok: true };
  const isCreator = record.createdBy === actorId || record.userId === actorId;
  if (!isCreator) {
    return {
      ok: false,
      error: 'Members can only modify records they created. This record belongs to another member.',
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
    // Best-effort audit.
  }
}

// ── Record lifecycle ────────────────────────────────────────────────

export async function createRecord(
  input: CreateRecordInput
): Promise<RecordResult<{ record: Record<string, unknown> }>> {
  const role = assertWritableRole(input.actorRole);
  if (!role.ok) return role;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  if (!loaded.object.isActive) {
    return {
      ok: false,
      error: `Object "${loaded.object.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }

  const validated = validateRecordValues(loaded.fields, input.dataValues);
  if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };

  // Members create their OWN records (createdBy = actor). Admins/owners
  // also create records owned by the acting admin — ownership stays
  // honest rather than silently reassigning.
  const record = await db.customObjectRecord.create({
    data: {
      objectId: loaded.object.id,
      userId: input.actorId,
      orgId: input.orgId ?? null,
      dataValues: JSON.stringify(validated.normalized),
      createdBy: input.actorId,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_record_created',
    resource: 'custom_object_record',
    resourceId: (record as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      orgId: input.orgId ?? null,
      objectApiName: loaded.object.apiName,
    },
  });

  // NEW-11 S2: best-effort workflow-rule evaluation after a successful
  // create. Lazy import + catch so a workflow problem (or a test db
  // mock without the workflow models) can never break the record write.
  try {
    const { runRulesForRecord } = await import('@/lib/custom-objects/workflow-rule-service');
    await runRulesForRecord({
      objectId: loaded.object.id,
      recordId: (record as { id: string }).id,
      event: 'record_created',
      actorScope: { userId: input.userId, orgId: input.orgId ?? null },
    });
  } catch {
    // Best-effort — never block the write.
  }

  return { ok: true, record };
}

export async function updateRecord(
  input: UpdateRecordInput
): Promise<RecordResult<{ record: Record<string, unknown> }>> {
  const role = assertWritableRole(input.actorRole);
  if (!role.ok) return role;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  if (!loaded.object.isActive) {
    return {
      ok: false,
      error: `Object "${loaded.object.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }

  const existing = await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: loaded.object.id,
      ...recordScope(input.userId, input.orgId),
    },
  });
  if (!existing) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }

  const permission = assertRecordWritePermission(
    existing as { createdBy?: string | null; userId: string },
    input.actorId,
    input.actorRole
  );
  if (!permission.ok) return permission;

  if (!input.dataValues || typeof input.dataValues !== 'object' || Array.isArray(input.dataValues)) {
    return { ok: false, error: 'dataValues must be an object.', code: 'invalid_input' };
  }

  // Patch semantics: merge the patch onto the stored values, then
  // re-validate the FULL map (unknown keys + required + types).
  const merged = {
    ...parseJsonObject((existing as { dataValues?: string }).dataValues),
    ...input.dataValues,
  };
  const validated = validateRecordValues(loaded.fields, merged);
  if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };

  const record = await db.customObjectRecord.update({
    where: { id: (existing as { id: string }).id },
    data: {
      dataValues: JSON.stringify(validated.normalized),
      updatedBy: input.actorId,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_record_updated',
    resource: 'custom_object_record',
    resourceId: (existing as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      objectApiName: loaded.object.apiName,
    },
  });

  // NEW-11 S2: best-effort workflow-rule evaluation after a successful
  // update (changedFields = the keys present in the patch). Lazy
  // import + catch so a workflow problem (or a test db mock without
  // the workflow models) can never break the record write.
  try {
    const { runRulesForRecord } = await import('@/lib/custom-objects/workflow-rule-service');
    await runRulesForRecord({
      objectId: loaded.object.id,
      recordId: (existing as { id: string }).id,
      event: 'record_updated',
      changedFields: Object.keys(input.dataValues),
      actorScope: { userId: input.userId, orgId: input.orgId ?? null },
    });
  } catch {
    // Best-effort — never block the write.
  }

  return { ok: true, record };
}

export async function deleteRecord(input: {
  objectId: string;
  recordId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): Promise<RecordResult<{ deleted: true }>> {
  const role = assertWritableRole(input.actorRole);
  if (!role.ok) return role;

  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  if (!loaded.object.isActive) {
    return {
      ok: false,
      error: `Object "${loaded.object.apiName}" is archived and read-only.`,
      code: 'validation',
    };
  }

  const existing = await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: loaded.object.id,
      ...recordScope(input.userId, input.orgId),
    },
  });
  if (!existing) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }

  const permission = assertRecordWritePermission(
    existing as { createdBy?: string | null; userId: string },
    input.actorId,
    input.actorRole
  );
  if (!permission.ok) return permission;

  await db.customObjectRecord.delete({
    where: { id: (existing as { id: string }).id },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_record_deleted',
    resource: 'custom_object_record',
    resourceId: (existing as { id: string }).id,
    details: {
      objectId: loaded.object.id,
      objectApiName: loaded.object.apiName,
    },
  });

  return { ok: true, deleted: true };
}

export async function getRecord(input: {
  objectId: string;
  recordId: string;
  userId: string;
  orgId?: string | null;
}): Promise<RecordResult<{ record: Record<string, unknown> }>> {
  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;
  const record = await db.customObjectRecord.findFirst({
    where: {
      id: input.recordId,
      objectId: loaded.object.id,
      ...recordScope(input.userId, input.orgId),
    },
  });
  if (!record) {
    return { ok: false, error: 'Record not found for this object.', code: 'not_found' };
  }
  return {
    ok: true,
    record: { ...record, dataValues: parseJsonObject((record as { dataValues?: string }).dataValues) },
  };
}

// ── Listing (bounded, in-memory filtering) ──────────────────────────

function clampLimit(limit: unknown): number {
  const parsed = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(parsed)) return DEFAULT_RECORD_LIST_LIMIT;
  return Math.min(MAX_RECORD_LIST_LIMIT, Math.max(1, Math.floor(parsed)));
}

function clampOffset(offset: unknown): number {
  const parsed = typeof offset === 'number' ? offset : Number(offset);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

export async function listRecords(
  input: ListRecordsInput
): Promise<RecordResult<{ records: Record<string, unknown>[]; total: number; limit: number; offset: number }>> {
  const loaded = await loadObjectWithFields(input);
  if (!loaded.ok) return loaded;

  const limit = clampLimit(input.limit);
  const offset = clampOffset(input.offset);
  const sortBy = input.sortBy === 'updatedAt' ? 'updatedAt' : 'createdAt';
  const sortDir = input.sortDir === 'asc' ? 'asc' : 'desc';

  const scopeWhere = {
    objectId: loaded.object.id,
    ...recordScope(input.userId, input.orgId),
  };

  const filters = Array.isArray(input.filters) ? input.filters : [];
  let predicate: ((dataValues: Record<string, unknown>) => boolean) | null = null;
  if (filters.length > 0) {
    const filterDefs: FilterableFieldDef[] = loaded.fields.map((f) => ({
      apiName: f.apiName,
      fieldType: f.fieldType,
    }));
    const built = buildRecordFilters(filterDefs, filters);
    if (!built.ok) {
      return { ok: false, error: built.error, code: built.code === 'invalid_input' ? 'invalid_input' : 'validation' };
    }
    predicate = built.predicate;
  }

  if (!predicate) {
    // No filters: DB-level pagination (bounded by the capped limit).
    const total = await db.customObjectRecord.count({ where: scopeWhere });
    const rows = await db.customObjectRecord.findMany({
      where: scopeWhere,
      orderBy: { [sortBy]: sortDir },
      skip: offset,
      take: limit,
    });
    return {
      ok: true,
      records: rows.map((r) => ({
        ...r,
        dataValues: parseJsonObject((r as { dataValues?: string }).dataValues),
      })),
      total,
      limit,
      offset,
    };
  }

  // Filtered: bounded in-memory scan over ONE object's records.
  // Deterministic fetch order; refusal (not silent truncation) past the cap.
  const rows = await db.customObjectRecord.findMany({
    where: scopeWhere,
    orderBy: { createdAt: 'asc' },
    take: MAX_FILTER_SCAN + 1,
  });
  if (rows.length > MAX_FILTER_SCAN) {
    return {
      ok: false,
      error: `This object has more than ${MAX_FILTER_SCAN} records — in-memory filtering is capped at ${MAX_FILTER_SCAN} to stay bounded. Browse without filters (paginated) or narrow the dataset.`,
      code: 'too_large',
    };
  }

  const filtered = rows
    .map((r) => ({
      row: r,
      values: parseJsonObject((r as { dataValues?: string }).dataValues),
    }))
    .filter((entry) => predicate!(entry.values));

  filtered.sort((a, b) => {
    const av = String((a.row as Record<string, unknown>)[sortBy] ?? '');
    const bv = String((b.row as Record<string, unknown>)[sortBy] ?? '');
    const result = av === bv ? 0 : av > bv ? 1 : -1; // ISO/Date strings compare correctly
    return sortDir === 'asc' ? result : -result;
  });

  const page = filtered.slice(offset, offset + limit).map((entry) => ({
    ...entry.row,
    dataValues: entry.values,
  }));

  return { ok: true, records: page, total: filtered.length, limit, offset };
}
