// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Definition Service (NEW-11, issue #217)
//
// Enterprise custom objects: admin-defined objects with validated field
// definitions. DDL (create/update/delete object, add/update/remove
// field) is OWNER/ADMIN-ONLY for workspace (org) scope; in personal
// scope the creating user is the implicit owner of their objects.
//
// Honesty rules enforced here:
// - Object apiName is IMMUTABLE after creation (it is the stable key).
// - Hard delete only when the object has NO records. With records and
//   force=true the object is ARCHIVED (isActive=false) — records are
//   preserved; hard delete is impossible until the object is empty.
// - A REQUIRED field cannot be added to an object that already has
//   records (existing rows would violate it) — the admin is told to
//   make it optional or export/migrate first.
// - Field apiName and fieldType are immutable once records exist.
// - Removing a field is rejected while any record holds a value for it.
// - Every DDL transition writes a best-effort AuditLog row.
//
// Tenant scope: definitions are keyed on (userId, orgId) where userId
// is the WORKSPACE OWNER id for org scope (all members share the
// definitions) and the user's own id for personal scope. Records are
// listed read-all within the workspace (see record-service).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export const CUSTOM_OBJECT_FIELD_TYPES = [
  'text',
  'number',
  'date',
  'boolean',
  'select',
  'multiselect',
  'email',
  'url',
] as const;
export type CustomObjectFieldType = (typeof CUSTOM_OBJECT_FIELD_TYPES)[number];

/** Object apiName: lowercase letter first, 2-40 chars total. */
export const OBJECT_API_NAME_REGEX = /^[a-z][a-z0-9_]{1,39}$/;
/** Field apiName: lowercase letter first, 1-40 chars total. */
export const FIELD_API_NAME_REGEX = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * apiNames reserved by core CRM models. Custom objects may never use
 * these keys — collision with core entities is forbidden.
 */
export const RESERVED_OBJECT_API_NAMES = [
  'lead',
  'leads',
  'company',
  'companies',
  'deal',
  'deals',
  'task',
  'tasks',
  'user',
  'users',
  'meeting',
  'meetings',
] as const;

export const MIN_FIELDS_PER_OBJECT = 1;
export const MAX_FIELDS_PER_OBJECT = 50;
export const MAX_TEXT_VALUE_LENGTH = 10_000;

export type CustomObjectResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'invalid_input';

export type CustomObjectResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: CustomObjectResultCode };

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Types that accept a validation {min,max,pattern} rule. */
const VALIDATABLE_TYPES = ['text', 'number', 'date', 'email', 'url'] as const;

// ── Types ───────────────────────────────────────────────────────────

export interface CustomFieldInput {
  apiName: string;
  label: string;
  fieldType: string;
  options?: unknown;
  isRequired?: boolean;
  validation?: unknown;
}

export interface CreateCustomObjectInput {
  /** Workspace scope owner id (org owner for enterprise, the user for personal). */
  userId: string;
  orgId?: string | null;
  /** Acting user id (audit + personal-scope ownership check). */
  actorId: string;
  /** Server-resolved workspace role of the actor. */
  actorRole: string;
  label: string;
  labelPlural: string;
  apiName?: string;
  description?: string | null;
  fields: CustomFieldInput[];
}

export interface UpdateCustomObjectInput {
  objectId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  label?: string;
  description?: string | null;
  primaryField?: string | null;
  isActive?: boolean;
  /** Never updatable — included so we can reject it honestly. */
  apiName?: string;
}

export interface DeleteCustomObjectInput {
  objectId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  force?: boolean;
}

export interface AddCustomObjectFieldInput {
  objectId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  field: CustomFieldInput;
}

export interface UpdateCustomObjectFieldInput {
  objectId: string;
  fieldId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
  label?: string;
  options?: unknown;
  validation?: unknown;
  /** Immutable once records exist — included so we can reject honestly. */
  apiName?: string;
  fieldType?: string;
}

export interface RemoveCustomObjectFieldInput {
  objectId: string;
  fieldId: string;
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}

// ── Scope & permission helpers ──────────────────────────────────────

export interface WorkspaceScope {
  /** Org owner id (enterprise) or the user id (personal). */
  userId: string;
  orgId: string | null;
}

export interface WorkspaceActor {
  scope: WorkspaceScope;
  actorId: string;
  actorRole: 'owner' | 'admin' | 'member' | 'viewer';
}

/**
 * Resolve the acting user's workspace scope + role from their session.
 *
 * - No org → personal scope; the user is the implicit owner.
 * - Org → the scope owner is the ORGANIZATION owner (definitions are
 *   shared workspace-wide) and the role comes from the ACTIVE
 *   OrgMember row — the same resolution the team routes use.
 */
export async function resolveWorkspaceActor(user: {
  id: string;
  orgId: string | null;
}): Promise<CustomObjectResult<WorkspaceActor>> {
  if (!user.orgId) {
    return {
      ok: true,
      scope: { userId: user.id, orgId: null },
      actorId: user.id,
      actorRole: 'owner',
    };
  }
  const org = await db.organization.findUnique({
    where: { id: user.orgId },
    select: { ownerId: true },
  });
  if (!org) {
    return { ok: false, error: 'Workspace not found.', code: 'not_found' };
  }
  const membership = await db.orgMember.findFirst({
    where: { orgId: user.orgId, userId: user.id, status: 'active' },
    select: { role: true },
  });
  if (!membership) {
    return {
      ok: false,
      error: 'You do not have an active membership in this workspace.',
      code: 'forbidden',
    };
  }
  const role = membership.role as WorkspaceActor['actorRole'];
  return {
    ok: true,
    scope: { userId: org.ownerId, orgId: user.orgId },
    actorId: user.id,
    actorRole: role,
  };
}

/**
 * DDL permission gate — REAL enforcement (not just route-level):
 * - Enterprise (orgId set): only workspace owner/admin may run DDL.
 * - Personal (no orgId): only the user themself (implicit owner).
 */
function assertDdlPermission(input: {
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}): { ok: true } | { ok: false; error: string; code: 'forbidden' } {
  if (input.orgId) {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Custom object definitions can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (input.actorId !== input.userId) {
    return {
      ok: false,
      error: 'Personal custom objects can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/** Tenant-scoped object lookup. Scope filter is always applied. */
async function loadObject(params: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}) {
  return db.customObject.findFirst({
    where: {
      id: params.objectId,
      userId: params.userId,
      orgId: params.orgId ?? null,
    },
  });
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

// ── Field-definition validation ─────────────────────────────────────

type ParsedOptions =
  | { ok: true; options: string[] }
  | { ok: false; error: string };

function parseOptions(raw: unknown): ParsedOptions {
  let list: unknown = raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      list = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'options must be a JSON array of strings.' };
    }
  }
  if (!Array.isArray(list)) {
    return { ok: false, error: 'options must be an array of strings.' };
  }
  const options: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') {
      return { ok: false, error: 'Every option must be a non-empty string.' };
    }
    const trimmed = item.trim();
    if (options.includes(trimmed)) {
      return { ok: false, error: `Duplicate option "${trimmed}".` };
    }
    options.push(trimmed);
  }
  return { ok: true, options };
}

interface ValidatedFieldDefinition {
  apiName: string;
  label: string;
  fieldType: CustomObjectFieldType;
  options: string;
  isRequired: boolean;
  validation: string;
}

type FieldValidation =
  | { ok: true; field: ValidatedFieldDefinition }
  | { ok: false; error: string };

/** Validation {min,max,pattern} rules, checked per fieldType. */
function validateValidationRule(
  fieldType: CustomObjectFieldType,
  raw: unknown
): { ok: true; rule: { min?: number; max?: number; pattern?: string } } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, rule: {} };
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      return validateValidationRule(fieldType, JSON.parse(raw));
    } catch {
      return { ok: false, error: 'validation must be a JSON object { min, max, pattern }.' };
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'validation must be an object { min, max, pattern }.' };
  }
  const rule = raw as { min?: unknown; max?: unknown; pattern?: unknown };
  const clean: { min?: number; max?: number; pattern?: string } = {};

  const isDate = fieldType === 'date';
  const isNumber = fieldType === 'number';
  const isLengthBounded = fieldType === 'text' || fieldType === 'email' || fieldType === 'url';

  for (const key of ['min', 'max'] as const) {
    const value = rule[key];
    if (value === undefined || value === null) continue;
    if (isNumber) {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) {
        return { ok: false, error: `validation.${key} for a number field must be a finite number.` };
      }
      clean[key] = n;
    } else if (isDate) {
      if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value)) {
        return { ok: false, error: `validation.${key} for a date field must be an ISO date string.` };
      }
      clean[key] = value as unknown as number;
    } else if (isLengthBounded) {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isInteger(n) || n < 0) {
        return { ok: false, error: `validation.${key} for a ${fieldType} field must be a non-negative integer (length bound).` };
      }
      clean[key] = n;
    } else {
      return {
        ok: false,
        error: `validation.${key} is not supported for ${fieldType} fields.`,
      };
    }
  }

  if (rule.pattern !== undefined && rule.pattern !== null) {
    if (!isLengthBounded) {
      return {
        ok: false,
        error: `validation.pattern is only supported for text, email and url fields.`,
      };
    }
    if (typeof rule.pattern !== 'string') {
      return { ok: false, error: 'validation.pattern must be a string containing a regular expression.' };
    }
    try {
      new RegExp(rule.pattern);
    } catch {
      return { ok: false, error: 'validation.pattern is not a valid regular expression.' };
    }
    clean.pattern = rule.pattern;
  }

  if (clean.min !== undefined && clean.max !== undefined) {
    if (isNumber || isLengthBounded) {
      if (Number(clean.min) > Number(clean.max)) {
        return { ok: false, error: 'validation.min must be less than or equal to validation.max.' };
      }
    }
  }
  return { ok: true, rule: clean };
}

export function validateFieldDefinition(input: CustomFieldInput): FieldValidation {
  const apiName = (input.apiName ?? '').trim();
  if (!FIELD_API_NAME_REGEX.test(apiName)) {
    return {
      ok: false,
      error: 'Field apiName must match ^[a-z][a-z0-9_]{0,39}$ (lowercase letter first, then letters/digits/underscore, max 40 chars).',
    };
  }
  const label = (input.label ?? '').trim();
  if (!label) {
    return { ok: false, error: `Field label is required for "${apiName}".` };
  }
  if (!CUSTOM_OBJECT_FIELD_TYPES.includes(input.fieldType as CustomObjectFieldType)) {
    return {
      ok: false,
      error: `Field "${apiName}": fieldType must be one of ${CUSTOM_OBJECT_FIELD_TYPES.join(', ')}.`,
    };
  }
  const fieldType = input.fieldType as CustomObjectFieldType;

  let options: string[] = [];
  if (fieldType === 'select' || fieldType === 'multiselect') {
    const parsed = parseOptions(input.options);
    if (!parsed.ok) return { ok: false, error: `Field "${apiName}": ${parsed.error}` };
    if (parsed.options.length < 1) {
      return {
        ok: false,
        error: `Field "${apiName}": ${fieldType} fields require at least one option.`,
      };
    }
    options = parsed.options;
  } else if (
    input.options !== undefined &&
    input.options !== null &&
    input.options !== '' &&
    input.options !== '[]'
  ) {
    return {
      ok: false,
      error: `Field "${apiName}": options are only allowed for select and multiselect fields.`,
    };
  }

  if (!(VALIDATABLE_TYPES as readonly string[]).includes(fieldType)) {
    const hasValidation =
      input.validation !== undefined &&
      input.validation !== null &&
      input.validation !== '' &&
      input.validation !== '{}';
    if (hasValidation) {
      return {
        ok: false,
        error: `Field "${apiName}": validation rules are only supported for text, number, date, email and url fields.`,
      };
    }
  } else {
    const rule = validateValidationRule(fieldType, input.validation);
    if (!rule.ok) return { ok: false, error: `Field "${apiName}": ${rule.error}` };
    return {
      ok: true,
      field: {
        apiName,
        label,
        fieldType,
        options: JSON.stringify(options),
        isRequired: input.isRequired === true,
        validation: JSON.stringify(rule.rule),
      },
    };
  }

  return {
    ok: true,
    field: {
      apiName,
      label,
      fieldType,
      options: JSON.stringify(options),
      isRequired: input.isRequired === true,
      validation: '{}',
    },
  };
}

/**
 * Derive a stable object apiName from labelPlural: lowercase, spaces
 * and separators → underscore, only [a-z0-9_] kept. Returns null when
 * no valid apiName can be derived.
 */
export function deriveApiNameFromLabelPlural(labelPlural: string): string | null {
  const derived = labelPlural
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!OBJECT_API_NAME_REGEX.test(derived)) return null;
  return derived;
}

// ── Object lifecycle ────────────────────────────────────────────────

export async function createCustomObject(
  input: CreateCustomObjectInput
): Promise<CustomObjectResult<{ object: Record<string, unknown> }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const label = (input.label ?? '').trim();
  if (!label) return { ok: false, error: 'label is required.', code: 'validation' };
  const labelPlural = (input.labelPlural ?? '').trim();
  if (!labelPlural) return { ok: false, error: 'labelPlural is required.', code: 'validation' };

  let apiName = (input.apiName ?? '').trim();
  if (!apiName) {
    const derived = deriveApiNameFromLabelPlural(labelPlural);
    if (!derived) {
      return {
        ok: false,
        error: 'Could not derive a valid apiName from labelPlural. Provide an apiName matching ^[a-z][a-z0-9_]{1,39}$.',
        code: 'validation',
      };
    }
    apiName = derived;
  }
  if (!OBJECT_API_NAME_REGEX.test(apiName)) {
    return {
      ok: false,
      error: 'Object apiName must match ^[a-z][a-z0-9_]{1,39}$ (lowercase letter first, then letters/digits/underscore, 2-40 chars).',
      code: 'validation',
    };
  }
  if ((RESERVED_OBJECT_API_NAMES as readonly string[]).includes(apiName)) {
    return {
      ok: false,
      error: `apiName "${apiName}" is reserved by a core CRM model. Choose a different key.`,
      code: 'validation',
    };
  }

  if (!Array.isArray(input.fields) || input.fields.length < MIN_FIELDS_PER_OBJECT) {
    return {
      ok: false,
      error: `At least ${MIN_FIELDS_PER_OBJECT} field is required to create a custom object.`,
      code: 'validation',
    };
  }
  if (input.fields.length > MAX_FIELDS_PER_OBJECT) {
    return {
      ok: false,
      error: `An object can have at most ${MAX_FIELDS_PER_OBJECT} fields.`,
      code: 'validation',
    };
  }

  const validatedFields: ValidatedFieldDefinition[] = [];
  const seen = new Set<string>();
  for (const rawField of input.fields) {
    const validated = validateFieldDefinition(rawField);
    if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };
    const field = validated.field;
    if (seen.has(field.apiName)) {
      return {
        ok: false,
        error: `Duplicate field apiName "${field.apiName}" in the request.`,
        code: 'validation',
      };
    }
    seen.add(field.apiName);
    validatedFields.push(field);
  }

  const orgId = input.orgId ?? null;
  const existing = await db.customObject.findFirst({
    where: { userId: input.userId, orgId, apiName },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A custom object with apiName "${apiName}" already exists in this workspace.`,
      code: 'conflict',
    };
  }

  const object = await db.customObject.create({
    data: {
      userId: input.userId,
      orgId,
      apiName,
      label,
      labelPlural,
      description: (input.description ?? '').trim() || null,
      primaryField: validatedFields[0].apiName,
      isActive: true,
      createdBy: input.actorId,
    },
  });

  for (const field of validatedFields) {
    await db.customObjectField.create({
      data: { objectId: (object as { id: string }).id, ...field },
    });
  }

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_created',
    resource: 'custom_object',
    resourceId: (object as { id: string }).id,
    details: {
      orgId,
      apiName,
      label,
      fieldCount: validatedFields.length,
      fieldApiNames: validatedFields.map((f) => f.apiName),
    },
  });

  return { ok: true, object };
}

export async function updateCustomObject(
  input: UpdateCustomObjectInput
): Promise<CustomObjectResult<{ object: Record<string, unknown> }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const existing = await loadObject({
    objectId: input.objectId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }

  if (input.apiName !== undefined && input.apiName !== existing.apiName) {
    return {
      ok: false,
      error: 'apiName is immutable — it is the stable key for the object and its records.',
      code: 'validation',
    };
  }

  const data: Record<string, unknown> = {};
  if (input.label !== undefined) {
    const label = input.label.trim();
    if (!label) return { ok: false, error: 'label cannot be empty.', code: 'validation' };
    data.label = label;
  }
  if (input.description !== undefined) {
    data.description = (input.description ?? '').trim() || null;
  }
  if (input.isActive !== undefined) {
    if (typeof input.isActive !== 'boolean') {
      return { ok: false, error: 'isActive must be a boolean.', code: 'validation' };
    }
    data.isActive = input.isActive;
  }
  if (input.primaryField !== undefined) {
    if (input.primaryField === null || input.primaryField === '') {
      data.primaryField = null;
    } else {
      const field = await db.customObjectField.findFirst({
        where: { objectId: existing.id, apiName: input.primaryField },
        select: { id: true },
      });
      if (!field) {
        return {
          ok: false,
          error: `primaryField "${input.primaryField}" is not a defined field of this object.`,
          code: 'validation',
        };
      }
      data.primaryField = input.primaryField;
    }
  }
  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }

  const object = await db.customObject.update({
    where: { id: existing.id },
    data,
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_updated',
    resource: 'custom_object',
    resourceId: existing.id,
    details: { orgId: input.orgId ?? null, apiName: existing.apiName, changed: Object.keys(data) },
  });

  return { ok: true, object };
}

export async function deleteCustomObject(
  input: DeleteCustomObjectInput
): Promise<CustomObjectResult<{ deleted?: boolean; archived?: boolean; object?: Record<string, unknown> }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const existing = await loadObject({
    objectId: input.objectId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }

  const recordCount = await db.customObjectRecord.count({
    where: {
      objectId: existing.id,
      ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
    },
  });

  if (recordCount > 0 && !input.force) {
    return {
      ok: false,
      error: `This object has ${recordCount} record(s). Delete is guarded to prevent silent data loss. Pass force=true to archive it instead (records are preserved, the object is deactivated). Hard delete is only possible when the object has no records.`,
      code: 'validation',
    };
  }

  if (recordCount > 0 && input.force) {
    // Force on a non-empty object ARCHIVES (soft-deactivates); it never
    // destroys records. Hard delete requires an empty object.
    const object = await db.customObject.update({
      where: { id: existing.id },
      data: { isActive: false },
    });
    await writeAudit({
      userId: input.actorId,
      action: 'custom_object_archived',
      resource: 'custom_object',
      resourceId: existing.id,
      details: { orgId: input.orgId ?? null, apiName: existing.apiName, recordCount },
    });
    return { ok: true, archived: true, object };
  }

  // Empty object — hard delete (fields first, then the definition).
  await db.customObjectField.deleteMany({ where: { objectId: existing.id } });
  await db.customObject.delete({ where: { id: existing.id } });
  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_deleted',
    resource: 'custom_object',
    resourceId: existing.id,
    details: { orgId: input.orgId ?? null, apiName: existing.apiName, recordCount: 0 },
  });
  return { ok: true, deleted: true };
}

// ── Field lifecycle ─────────────────────────────────────────────────

export async function addCustomObjectField(
  input: AddCustomObjectFieldInput
): Promise<CustomObjectResult<{ field: Record<string, unknown> }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const existing = await loadObject({
    objectId: input.objectId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }

  const validated = validateFieldDefinition(input.field);
  if (!validated.ok) return { ok: false, error: validated.error, code: 'validation' };
  const field = validated.field;

  const fieldCount = await db.customObjectField.count({ where: { objectId: existing.id } });
  if (fieldCount + 1 > MAX_FIELDS_PER_OBJECT) {
    return {
      ok: false,
      error: `An object can have at most ${MAX_FIELDS_PER_OBJECT} fields.`,
      code: 'validation',
    };
  }

  const duplicate = await db.customObjectField.findFirst({
    where: { objectId: existing.id, apiName: field.apiName },
    select: { id: true },
  });
  if (duplicate) {
    return {
      ok: false,
      error: `A field with apiName "${field.apiName}" already exists on this object.`,
      code: 'conflict',
    };
  }

  if (field.isRequired) {
    const recordCount = await db.customObjectRecord.count({
      where: {
        objectId: existing.id,
        ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
      },
    });
    if (recordCount > 0) {
      return {
        ok: false,
        error: `Cannot add a REQUIRED field "${field.apiName}": this object already has ${recordCount} record(s) and every one of them would violate it. Make the field optional, or export/migrate the records with values first.`,
        code: 'validation',
      };
    }
  }

  const created = await db.customObjectField.create({
    data: { objectId: existing.id, ...field },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_field_added',
    resource: 'custom_object',
    resourceId: existing.id,
    details: {
      orgId: input.orgId ?? null,
      apiName: existing.apiName,
      fieldApiName: field.apiName,
      fieldType: field.fieldType,
      isRequired: field.isRequired,
    },
  });

  return { ok: true, field: created };
}

export async function updateCustomObjectField(
  input: UpdateCustomObjectFieldInput
): Promise<CustomObjectResult<{ field: Record<string, unknown> }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const existing = await loadObject({
    objectId: input.objectId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const field = await db.customObjectField.findFirst({
    where: { id: input.fieldId, objectId: existing.id },
  });
  if (!field) {
    return { ok: false, error: 'Field not found on this object.', code: 'not_found' };
  }

  const recordCount = await db.customObjectRecord.count({
    where: {
      objectId: existing.id,
      ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
    },
  });

  // apiName + fieldType are immutable once records exist.
  const apiNameChange = input.apiName !== undefined && input.apiName !== field.apiName;
  if (apiNameChange && recordCount > 0) {
    return {
      ok: false,
      error: `Field apiName is immutable once the object has records (it is the storage key inside every record). Export/migrate the ${recordCount} record(s) first if you must rename it.`,
      code: 'validation',
    };
  }
  const typeChange = input.fieldType !== undefined && input.fieldType !== field.fieldType;
  if (typeChange && recordCount > 0) {
    return {
      ok: false,
      error: `Field type is immutable once the object has records — changing it would invalidate existing stored values. Export/migrate the ${recordCount} record(s) first.`,
      code: 'validation',
    };
  }

  const data: Record<string, unknown> = {};

  if (input.apiName !== undefined) {
    const apiName = input.apiName.trim();
    if (!FIELD_API_NAME_REGEX.test(apiName)) {
      return {
        ok: false,
        error: 'Field apiName must match ^[a-z][a-z0-9_]{0,39}$.',
        code: 'validation',
      };
    }
    if (apiName !== field.apiName) {
      const duplicate = await db.customObjectField.findFirst({
        where: { objectId: existing.id, apiName },
        select: { id: true },
      });
      if (duplicate) {
        return {
          ok: false,
          error: `A field with apiName "${apiName}" already exists on this object.`,
          code: 'conflict',
        };
      }
    }
    data.apiName = apiName;
  }

  const effectiveType =
    (input.fieldType as CustomObjectFieldType | undefined) ??
    (field.fieldType as CustomObjectFieldType);

  if (input.fieldType !== undefined) {
    if (!CUSTOM_OBJECT_FIELD_TYPES.includes(input.fieldType as CustomObjectFieldType)) {
      return {
        ok: false,
        error: `fieldType must be one of ${CUSTOM_OBJECT_FIELD_TYPES.join(', ')}.`,
        code: 'validation',
      };
    }
    data.fieldType = input.fieldType;
  }

  if (input.label !== undefined) {
    const label = input.label.trim();
    if (!label) return { ok: false, error: 'label cannot be empty.', code: 'validation' };
    data.label = label;
  }

  if (input.options !== undefined) {
    if (effectiveType !== 'select' && effectiveType !== 'multiselect') {
      return {
        ok: false,
        error: 'options can only be updated for select and multiselect fields.',
        code: 'validation',
      };
    }
    const parsed = parseOptions(input.options);
    if (!parsed.ok) return { ok: false, error: parsed.error, code: 'validation' };
    if (parsed.options.length < 1) {
      return {
        ok: false,
        error: `${effectiveType} fields require at least one option.`,
        code: 'validation',
      };
    }
    // Narrowing = at least one previously allowed option is removed.
    const oldOptions = parseOptions(field.options);
    const removedOptions = (oldOptions.ok ? oldOptions.options : []).filter(
      (o) => !parsed.options.includes(o)
    );
    if (recordCount > 0 && removedOptions.length > 0) {
      // Existing records may hold removed options — scan honestly.
      const records = await db.customObjectRecord.findMany({
        where: {
          objectId: existing.id,
          ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
        },
        select: { dataValues: true },
      });
      const offenders = records.filter((record) => {
        let values: Record<string, unknown> = {};
        try {
          values = JSON.parse(record.dataValues || '{}');
        } catch {
          return false;
        }
        if (effectiveType === 'select') {
          return removedOptions.includes(String(values[field.apiName]));
        }
        if (effectiveType === 'multiselect') {
          const list = values[field.apiName];
          return Array.isArray(list) && list.some((v) => removedOptions.includes(String(v)));
        }
        return false;
      });
      if (offenders.length > 0) {
        return {
          ok: false,
          error: `Cannot remove option(s) [${removedOptions.join(', ')}]: ${offenders.length} record(s) still use them. Fix those records first, or add the new options without removing the old ones.`,
          code: 'validation',
        };
      }
    }
    data.options = JSON.stringify(parsed.options);
  }

  if (input.validation !== undefined) {
    const rule = validateValidationRule(effectiveType, input.validation);
    if (!rule.ok) return { ok: false, error: rule.error, code: 'validation' };
    data.validation = JSON.stringify(rule.rule);
  }

  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }

  const updated = await db.customObjectField.update({
    where: { id: field.id },
    data,
  });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_field_updated',
    resource: 'custom_object',
    resourceId: existing.id,
    details: {
      orgId: input.orgId ?? null,
      apiName: existing.apiName,
      fieldApiName: field.apiName,
      changed: Object.keys(data),
    },
  });

  return { ok: true, field: updated };
}

export async function removeCustomObjectField(
  input: RemoveCustomObjectFieldInput
): Promise<CustomObjectResult<{ removed: true; primaryFieldCleared?: boolean }>> {
  const permission = assertDdlPermission(input);
  if (!permission.ok) return permission;

  const existing = await loadObject({
    objectId: input.objectId,
    userId: input.userId,
    orgId: input.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const field = await db.customObjectField.findFirst({
    where: { id: input.fieldId, objectId: existing.id },
  });
  if (!field) {
    return { ok: false, error: 'Field not found on this object.', code: 'not_found' };
  }

  const recordCount = await db.customObjectRecord.count({
    where: {
      objectId: existing.id,
      ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
    },
  });

  if (recordCount > 0) {
    // Guarded: rejected while any record holds a value for this field.
    const records = await db.customObjectRecord.findMany({
      where: {
        objectId: existing.id,
        ...(input.orgId ? { orgId: input.orgId } : { userId: input.userId }),
      },
      select: { dataValues: true },
    });
    const holders = records.filter((record) => {
      let values: Record<string, unknown> = {};
      try {
        values = JSON.parse(record.dataValues || '{}');
      } catch {
        return false;
      }
      const value = values[field.apiName];
      return value !== undefined && value !== null;
    });
    if (holders.length > 0) {
      return {
        ok: false,
        error: `Cannot remove field "${field.apiName}": ${holders.length} of ${recordCount} record(s) still hold a value for it. Clear those values (or export/migrate the records) first.`,
        code: 'validation',
      };
    }
  }

  // If this field is the object's primary display field, clear the pointer.
  let primaryFieldCleared = false;
  if (existing.primaryField === field.apiName) {
    await db.customObject.update({
      where: { id: existing.id },
      data: { primaryField: null },
    });
    primaryFieldCleared = true;
  }

  await db.customObjectField.delete({ where: { id: field.id } });

  await writeAudit({
    userId: input.actorId,
    action: 'custom_object_field_removed',
    resource: 'custom_object',
    resourceId: existing.id,
    details: {
      orgId: input.orgId ?? null,
      apiName: existing.apiName,
      fieldApiName: field.apiName,
      recordCount,
      primaryFieldCleared,
    },
  });

  return { ok: true, removed: true, primaryFieldCleared };
}

// ── Reads ───────────────────────────────────────────────────────────

export async function listCustomObjects(params: {
  userId: string;
  orgId?: string | null;
  includeInactive?: boolean;
}): Promise<CustomObjectResult<{ objects: Record<string, unknown>[] }>> {
  const where: Record<string, unknown> = {
    userId: params.userId,
    orgId: params.orgId ?? null,
  };
  if (!params.includeInactive) where.isActive = true;
  const objects = await db.customObject.findMany({
    where,
    orderBy: { createdAt: 'desc' },
  });
  const withCounts: Record<string, unknown>[] = [];
  for (const object of objects) {
    const fieldCount = await db.customObjectField.count({
      where: { objectId: (object as { id: string }).id },
    });
    const recordCount = await db.customObjectRecord.count({
      where: {
        objectId: (object as { id: string }).id,
        ...(params.orgId ? { orgId: params.orgId } : { userId: params.userId }),
      },
    });
    withCounts.push({ ...object, fieldCount, recordCount });
  }
  return { ok: true, objects: withCounts };
}

export async function getCustomObject(params: {
  objectId: string;
  userId: string;
  orgId?: string | null;
}): Promise<CustomObjectResult<{ object: Record<string, unknown>; fields: Record<string, unknown>[]; recordCount: number }>> {
  const existing = await loadObject({
    objectId: params.objectId,
    userId: params.userId,
    orgId: params.orgId,
  });
  if (!existing) {
    return { ok: false, error: 'Custom object not found in this workspace.', code: 'not_found' };
  }
  const fields = await db.customObjectField.findMany({
    where: { objectId: existing.id },
    orderBy: { createdAt: 'asc' },
  });
  const recordCount = await db.customObjectRecord.count({
    where: {
      objectId: existing.id,
      ...(params.orgId ? { orgId: params.orgId } : { userId: params.userId }),
    },
  });
  return { ok: true, object: existing, fields, recordCount };
}
