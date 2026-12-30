// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Field Service (NEW-05, issue #211)
//
// Workspace-scoped custom field definitions (lead/company/deal) with a
// typed value store. apiName is immutable after creation; select and
// multiselect definitions require at least one option; every value is
// validated against its definition's fieldType before it is written.
// Deactivation is soft (isActive=false) so historical values survive.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export const CUSTOM_FIELD_ENTITY_TYPES = ['lead', 'company', 'deal'] as const;
export type CustomFieldEntityType = (typeof CUSTOM_FIELD_ENTITY_TYPES)[number];

export const CUSTOM_FIELD_TYPES = [
  'text',
  'number',
  'date',
  'select',
  'multiselect',
  'boolean',
  'url',
  'email',
] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

/** apiName: lowercase letter first, then letters/digits/underscore, max 40. */
export const API_NAME_REGEX = /^[a-z][a-z0-9_]{0,39}$/;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

export type CustomFieldResultCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'invalid_input';

export type CustomFieldResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: CustomFieldResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface CreateDefinitionInput {
  userId: string;
  orgId?: string | null;
  entityType: string;
  apiName: string;
  label: string;
  fieldType: string;
  options?: unknown;
  description?: string | null;
}

export interface UpdateDefinitionInput {
  definitionId: string;
  userId: string;
  label?: string;
  description?: string | null;
  options?: unknown;
}

export interface SetCustomFieldValueInput {
  userId: string;
  entityType: string;
  entityId: string;
  apiName: string;
  value: unknown;
}

export interface DefinitionRecord {
  id: string;
  userId: string;
  orgId: string | null;
  entityType: string;
  apiName: string;
  label: string;
  fieldType: string;
  options: string;
  description: string | null;
  isActive: boolean;
}

// ── Option parsing / validation ─────────────────────────────────────

function parseOptions(raw: unknown): { ok: true; options: string[] } | { ok: false; error: string } {
  let list: unknown[];
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { ok: false, error: 'options must be a JSON array of strings.' };
      list = parsed;
    } catch {
      return { ok: false, error: 'options must be valid JSON (array of strings).' };
    }
  } else if (Array.isArray(raw)) {
    list = raw;
  } else {
    return { ok: false, error: 'options must be an array of strings.' };
  }
  const options: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) {
      return { ok: false, error: 'Every option must be a non-empty string.' };
    }
    const option = item.trim();
    if (options.includes(option)) {
      return { ok: false, error: `Duplicate option "${option}".` };
    }
    options.push(option);
  }
  return { ok: true, options };
}

// ── Value validation (per fieldType) ───────────────────────────────

export function validateCustomFieldValue(
  fieldType: string,
  value: unknown,
  options: string[]
): { ok: true; normalized: string | null } | { ok: false; error: string } {
  // null / empty string clears the value for every type.
  if (value === null || value === undefined || value === '') {
    return { ok: true, normalized: null };
  }
  switch (fieldType) {
    case 'text': {
      if (typeof value !== 'string') return { ok: false, error: 'text value must be a string.' };
      return { ok: true, normalized: value };
    }
    case 'number': {
      const asNumber =
        typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
      if (!Number.isFinite(asNumber)) return { ok: false, error: 'number value must be a finite number.' };
      return { ok: true, normalized: String(asNumber) };
    }
    case 'date': {
      if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value.trim())) {
        return { ok: false, error: 'date value must be an ISO 8601 date (YYYY-MM-DD or full ISO timestamp).' };
      }
      const parsed = new Date(value.trim());
      if (Number.isNaN(parsed.getTime())) {
        return { ok: false, error: 'date value must be a valid ISO 8601 date.' };
      }
      return { ok: true, normalized: value.trim() };
    }
    case 'boolean': {
      if (typeof value === 'boolean') return { ok: true, normalized: value ? 'true' : 'false' };
      if (value === 'true' || value === 'false') {
        return { ok: true, normalized: value };
      }
      return { ok: false, error: "boolean value must be 'true' or 'false'." };
    }
    case 'url': {
      if (typeof value !== 'string') return { ok: false, error: 'url value must be a string.' };
      const trimmed = value.trim();
      if (!/^https?:\/\/\S+$/.test(trimmed)) {
        return { ok: false, error: 'url value must start with http:// or https://.' };
      }
      return { ok: true, normalized: trimmed };
    }
    case 'email': {
      if (typeof value !== 'string') return { ok: false, error: 'email value must be a string.' };
      const trimmed = value.trim();
      if (!EMAIL_REGEX.test(trimmed)) return { ok: false, error: 'email value is not a valid email address.' };
      return { ok: true, normalized: trimmed };
    }
    case 'select': {
      if (typeof value !== 'string') return { ok: false, error: 'select value must be a string.' };
      if (!options.includes(value)) {
        return { ok: false, error: `select value "${value}" is not one of the defined options.` };
      }
      return { ok: true, normalized: value };
    }
    case 'multiselect': {
      const list =
        Array.isArray(value) || (typeof value === 'string' && value.trim().startsWith('['))
          ? parseOptions(typeof value === 'string' ? value : JSON.stringify(value))
          : { ok: false as const, error: 'multiselect value must be an array (or JSON array string).' };
      if (!list.ok) return list;
      const values = list.options;
      if (values.some((v) => !options.includes(v))) {
        return { ok: false, error: 'multiselect values must all be defined options.' };
      }
      return { ok: true, normalized: JSON.stringify(values) };
    }
    default:
      return { ok: false, error: `Unsupported field type: ${fieldType}` };
  }
}

// ── Definitions ─────────────────────────────────────────────────────

export async function createCustomFieldDefinition(
  input: CreateDefinitionInput
): Promise<CustomFieldResult<{ definition: DefinitionRecord }>> {
  if (!input.userId) {
    return { ok: false, error: 'userId is required.', code: 'validation' };
  }
  if (!CUSTOM_FIELD_ENTITY_TYPES.includes(input.entityType as CustomFieldEntityType)) {
    return {
      ok: false,
      error: `entityType must be one of ${CUSTOM_FIELD_ENTITY_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }
  const apiName = (input.apiName ?? '').trim();
  if (!API_NAME_REGEX.test(apiName)) {
    return {
      ok: false,
      error: 'apiName must match ^[a-z][a-z0-9_]{0,39}$ (lowercase letter first, then letters/digits/underscore, max 40 chars).',
      code: 'validation',
    };
  }
  const label = (input.label ?? '').trim();
  if (!label) {
    return { ok: false, error: 'label is required.', code: 'validation' };
  }
  if (!CUSTOM_FIELD_TYPES.includes(input.fieldType as CustomFieldType)) {
    return {
      ok: false,
      error: `fieldType must be one of ${CUSTOM_FIELD_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }

  let options: string[] = [];
  if (input.fieldType === 'select' || input.fieldType === 'multiselect') {
    const parsed = parseOptions(input.options);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, code: 'validation' };
    }
    if (parsed.options.length < 1) {
      return {
        ok: false,
        error: `${input.fieldType} fields require at least one option.`,
        code: 'validation',
      };
    }
    options = parsed.options;
  } else if (input.options !== undefined && input.options !== null && input.options !== '' && input.options !== '[]') {
    return {
      ok: false,
      error: 'options are only allowed for select and multiselect fields.',
      code: 'validation',
    };
  }

  const existing = await db.customFieldDefinition.findFirst({
    where: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      entityType: input.entityType,
      apiName,
    },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A custom field with apiName "${apiName}" already exists for ${input.entityType} in this workspace.`,
      code: 'conflict',
    };
  }

  const definition = await db.customFieldDefinition.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      entityType: input.entityType,
      apiName,
      label,
      fieldType: input.fieldType,
      options: JSON.stringify(options),
      description: (input.description ?? '').trim() || null,
      isActive: true,
      createdBy: input.userId,
    },
  });
  return { ok: true, definition };
}

export async function updateCustomFieldDefinition(
  input: UpdateDefinitionInput
): Promise<CustomFieldResult<{ definition: DefinitionRecord }>> {
  const existing = await db.customFieldDefinition.findFirst({
    where: { id: input.definitionId, userId: input.userId },
  });
  if (!existing) {
    return { ok: false, error: 'Custom field definition not found.', code: 'not_found' };
  }
  const data: Record<string, string | null> = {};
  if (input.label !== undefined) {
    const label = input.label.trim();
    if (!label) return { ok: false, error: 'label cannot be empty.', code: 'validation' };
    data.label = label;
  }
  if (input.description !== undefined) {
    data.description = (input.description ?? '').trim() || null;
  }
  if (input.options !== undefined) {
    if (existing.fieldType !== 'select' && existing.fieldType !== 'multiselect') {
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
        error: `${existing.fieldType} fields require at least one option.`,
        code: 'validation',
      };
    }
    data.options = JSON.stringify(parsed.options);
  }
  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }
  const definition = await db.customFieldDefinition.update({
    where: { id: existing.id },
    data,
  });
  return { ok: true, definition };
}

/**
 * Soft-deactivate a definition. Existing values are preserved for
 * auditability; the field simply stops being editable/selectable.
 */
export async function deactivateCustomFieldDefinition(
  definitionId: string,
  userId: string
): Promise<CustomFieldResult<{ definition: DefinitionRecord }>> {
  const existing = await db.customFieldDefinition.findFirst({
    where: { id: definitionId, userId },
  });
  if (!existing) {
    return { ok: false, error: 'Custom field definition not found.', code: 'not_found' };
  }
  const definition = await db.customFieldDefinition.update({
    where: { id: existing.id },
    data: { isActive: false },
  });
  return { ok: true, definition };
}

// ── Values ──────────────────────────────────────────────────────────

/**
 * Tenant-check that the target entity actually belongs to the user
 * before a value is written onto it.
 */
async function assertEntityOwnership(
  entityType: string,
  entityId: string,
  userId: string
): Promise<boolean> {
  if (entityType === 'lead') {
    const lead = await db.lead.findFirst({ where: { id: entityId, userId }, select: { id: true } });
    return Boolean(lead);
  }
  if (entityType === 'company') {
    const company = await db.company.findFirst({ where: { id: entityId, userId }, select: { id: true } });
    return Boolean(company);
  }
  if (entityType === 'deal') {
    const deal = await db.deal.findFirst({ where: { id: entityId, userId }, select: { id: true } });
    return Boolean(deal);
  }
  return false;
}

export async function setCustomFieldValue(
  input: SetCustomFieldValueInput
): Promise<CustomFieldResult<{ value: unknown }>> {
  if (!CUSTOM_FIELD_ENTITY_TYPES.includes(input.entityType as CustomFieldEntityType)) {
    return {
      ok: false,
      error: `entityType must be one of ${CUSTOM_FIELD_ENTITY_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }
  if (!input.entityId || !input.apiName) {
    return { ok: false, error: 'entityId and apiName are required.', code: 'validation' };
  }
  const definition = await db.customFieldDefinition.findFirst({
    where: {
      userId: input.userId,
      entityType: input.entityType,
      apiName: input.apiName,
      isActive: true,
    },
  });
  if (!definition) {
    return {
      ok: false,
      error: `No active custom field "${input.apiName}" exists for ${input.entityType} in your workspace.`,
      code: 'not_found',
    };
  }
  const owned = await assertEntityOwnership(input.entityType, input.entityId, input.userId);
  if (!owned) {
    return { ok: false, error: `${input.entityType} not found in your workspace.`, code: 'not_found' };
  }
  const parsedOptions = parseOptions(definition.options);
  const options = parsedOptions.ok ? parsedOptions.options : [];
  const validated = validateCustomFieldValue(definition.fieldType, input.value, options);
  if (!validated.ok) {
    return { ok: false, error: validated.error, code: 'validation' };
  }
  const value = await db.customFieldValue.upsert({
    where: {
      definitionId_entityId: { definitionId: definition.id, entityId: input.entityId },
    },
    create: {
      definitionId: definition.id,
      entityType: input.entityType,
      entityId: input.entityId,
      value: validated.normalized,
      updatedBy: input.userId,
    },
    update: {
      value: validated.normalized,
      updatedBy: input.userId,
    },
  });
  return { ok: true, value };
}

/**
 * All definitions (active) + their stored values for one entity.
 * Tenant-scoped on definitions; values are joined by definition id.
 */
export async function getEntityFields(params: {
  userId: string;
  orgId?: string | null;
  entityType: string;
  entityId: string;
}): Promise<CustomFieldResult<{ fields: unknown[] }>> {
  if (!CUSTOM_FIELD_ENTITY_TYPES.includes(params.entityType as CustomFieldEntityType)) {
    return {
      ok: false,
      error: `entityType must be one of ${CUSTOM_FIELD_ENTITY_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }
  if (!params.entityId) {
    return { ok: false, error: 'entityId is required.', code: 'validation' };
  }
  const owned = await assertEntityOwnership(params.entityType, params.entityId, params.userId);
  if (!owned) {
    return { ok: false, error: `${params.entityType} not found in your workspace.`, code: 'not_found' };
  }
  const definitions = await db.customFieldDefinition.findMany({
    where: {
      userId: params.userId,
      orgId: params.orgId ?? undefined,
      entityType: params.entityType,
      isActive: true,
    },
    orderBy: { createdAt: 'asc' as const },
  });
  if (definitions.length === 0) {
    return { ok: true, fields: [] };
  }
  const values = await db.customFieldValue.findMany({
    where: {
      entityType: params.entityType,
      entityId: params.entityId,
      definitionId: { in: definitions.map((d: DefinitionRecord) => d.id) },
    },
  });
  const valueByDefinition = new Map<string, { id: string; value: string | null }>();
  for (const v of values as { definitionId: string; id: string; value: string | null }[]) {
    valueByDefinition.set(v.definitionId, v);
  }
  const fields = definitions.map((definition: DefinitionRecord) => ({
    definition,
    value: valueByDefinition.get(definition.id)?.value ?? null,
  }));
  return { ok: true, fields };
}
