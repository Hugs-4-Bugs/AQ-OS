// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Saved View Service (NEW-05, issue #211)
//
// Advanced filters / saved views. Filters are validated against an
// explicit SAFE_ALLOWED_FIELDS whitelist per entityType so a view can
// only ever query fields that are released, safe and intended for
// filtering — never arbitrary columns. applySavedView returns a
// STRUCTURED QUERY DESCRIPTION (not SQL); the lead list path consumes
// it and builds its own tenant-scoped query.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export const SAVED_VIEW_ENTITY_TYPES = ['lead', 'company', 'deal', 'task'] as const;
export type SavedViewEntityType = (typeof SAVED_VIEW_ENTITY_TYPES)[number];

export const FILTER_OPS = [
  'eq',
  'ne',
  'contains',
  'gt',
  'lt',
  'gte',
  'lte',
  'in',
  'between',
] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

/**
 * Whitelist of fields a saved view may filter/sort/display per entity.
 * Anything not listed here is rejected — this prevents saved views
 * from querying arbitrary or unreleased columns.
 */
export const SAFE_ALLOWED_FIELDS: Readonly<Record<SavedViewEntityType, readonly string[]>> = {
  lead: [
    'businessName',
    'ownerName',
    'website',
    'email',
    'phone',
    'city',
    'country',
    'niche',
    'stage',
    'customStageId',
    'source',
    'tags',
    'notes',
    'estimatedQuality',
    'estimatedRevenue',
    'rating',
    'isActive',
    'followUpAt',
    'createdAt',
    'updatedAt',
  ],
  company: [
    'name',
    'domain',
    'industry',
    'size',
    'website',
    'phone',
    'city',
    'country',
    'createdAt',
    'updatedAt',
  ],
  deal: [
    'title',
    'status',
    'projectType',
    'proposedPrice',
    'finalPrice',
    'currency',
    'createdAt',
    'updatedAt',
  ],
  task: ['title', 'status', 'priority', 'dueAt', 'createdAt', 'updatedAt'],
};

export type SavedViewResultCode = 'validation' | 'not_found' | 'conflict' | 'invalid_input';

export type SavedViewResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: SavedViewResultCode };

// ── Types ───────────────────────────────────────────────────────────

export interface ViewFilter {
  field: string;
  op: FilterOp;
  value: unknown;
}

export interface CreateSavedViewInput {
  userId: string;
  orgId?: string | null;
  name: string;
  entityType: string;
  filters?: unknown;
  sortBy?: string;
  sortDir?: string;
  columns?: unknown;
  isShared?: boolean;
  createdBy?: string | null;
}

export interface UpdateSavedViewInput {
  viewId: string;
  userId: string;
  name?: string;
  filters?: unknown;
  sortBy?: string;
  sortDir?: string;
  columns?: unknown;
  isShared?: boolean;
}

export interface SavedViewRecord {
  id: string;
  userId: string;
  orgId: string | null;
  name: string;
  entityType: string;
  filters: string;
  sortBy: string;
  sortDir: string;
  columns: string;
  isShared: boolean;
}

export interface StructuredQueryDescription {
  entityType: string;
  filters: ViewFilter[];
  sortBy: string;
  sortDir: 'asc' | 'desc';
  columns: string[];
}

// ── Validation ──────────────────────────────────────────────────────

function entityTypeOrError(entityType: string): SavedViewEntityType | null {
  return SAVED_VIEW_ENTITY_TYPES.includes(entityType as SavedViewEntityType)
    ? (entityType as SavedViewEntityType)
    : null;
}

export function validateViewFilters(
  entityType: string,
  filters: unknown
): { ok: true; filters: ViewFilter[] } | { ok: false; error: string } {
  const type = entityTypeOrError(entityType);
  if (!type) {
    return { ok: false, error: `entityType must be one of ${SAVED_VIEW_ENTITY_TYPES.join(', ')}.` };
  }
  if (filters === undefined || filters === null) return { ok: true, filters: [] };
  if (!Array.isArray(filters)) {
    return { ok: false, error: 'filters must be an array of {field, op, value} objects.' };
  }
  const allowed = SAFE_ALLOWED_FIELDS[type];
  const validated: ViewFilter[] = [];
  for (const raw of filters) {
    if (typeof raw !== 'object' || raw === null) {
      return { ok: false, error: 'Every filter must be an object with field, op and value.' };
    }
    const filter = raw as { field?: unknown; op?: unknown; value?: unknown };
    if (typeof filter.field !== 'string' || !filter.field) {
      return { ok: false, error: 'Every filter needs a non-empty field.' };
    }
    if (typeof filter.op !== 'string' || !FILTER_OPS.includes(filter.op as FilterOp)) {
      return {
        ok: false,
        error: `filter op must be one of ${FILTER_OPS.join(', ')} (got "${String(filter.op)}").`,
      };
    }
    if (!allowed.includes(filter.field)) {
      return {
        ok: false,
        error: `Field "${filter.field}" is not allowed in ${entityType} views. Allowed: ${allowed.join(', ')}.`,
      };
    }
    const op = filter.op as FilterOp;
    if (op === 'in') {
      if (!Array.isArray(filter.value) || filter.value.length === 0) {
        return { ok: false, error: `"in" filters need a non-empty array value.` };
      }
    }
    if (op === 'between') {
      if (
        !Array.isArray(filter.value) ||
        filter.value.length !== 2
      ) {
        return { ok: false, error: '"between" filters need a two-element array value [min, max].' };
      }
    }
    if (op === 'gt' || op === 'lt' || op === 'gte' || op === 'lte') {
      if (filter.value === null || filter.value === undefined || filter.value === '') {
        return { ok: false, error: `"${op}" filters need a non-empty value.` };
      }
    }
    validated.push({ field: filter.field, op, value: filter.value });
  }
  return { ok: true, filters: validated };
}

export function validateSortBy(entityType: string, sortBy: string): boolean {
  const type = entityTypeOrError(entityType);
  if (!type) return false;
  return SAFE_ALLOWED_FIELDS[type].includes(sortBy);
}

function validateColumns(
  entityType: string,
  columns: unknown
): { ok: true; columns: string[] } | { ok: false; error: string } {
  const type = entityTypeOrError(entityType);
  if (!type) {
    return { ok: false, error: `entityType must be one of ${SAVED_VIEW_ENTITY_TYPES.join(', ')}.` };
  }
  if (columns === undefined || columns === null) return { ok: true, columns: [] };
  if (!Array.isArray(columns)) {
    return { ok: false, error: 'columns must be an array of field keys.' };
  }
  const allowed = SAFE_ALLOWED_FIELDS[type];
  for (const column of columns) {
    if (typeof column !== 'string' || !allowed.includes(column)) {
      return {
        ok: false,
        error: `Column "${String(column)}" is not a known ${entityType} column key.`,
      };
    }
  }
  return { ok: true, columns: columns as string[] };
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ── Core operations ─────────────────────────────────────────────────

export async function createSavedView(
  input: CreateSavedViewInput
): Promise<SavedViewResult<{ view: SavedViewRecord }>> {
  if (!input.userId) {
    return { ok: false, error: 'userId is required.', code: 'validation' };
  }
  const type = entityTypeOrError(input.entityType);
  if (!type) {
    return {
      ok: false,
      error: `entityType must be one of ${SAVED_VIEW_ENTITY_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }
  const name = (input.name ?? '').trim();
  if (!name) {
    return { ok: false, error: 'View name is required.', code: 'validation' };
  }

  const filtersResult = validateViewFilters(input.entityType, input.filters);
  if (!filtersResult.ok) return { ok: false, error: filtersResult.error, code: 'validation' };

  const sortBy = input.sortBy ?? 'createdAt';
  if (!validateSortBy(input.entityType, sortBy)) {
    return {
      ok: false,
      error: `sortBy "${sortBy}" is not allowed for ${input.entityType} views.`,
      code: 'validation',
    };
  }
  const sortDir = input.sortDir ?? 'desc';
  if (sortDir !== 'asc' && sortDir !== 'desc') {
    return { ok: false, error: 'sortDir must be "asc" or "desc".', code: 'validation' };
  }
  const columnsResult = validateColumns(input.entityType, input.columns);
  if (!columnsResult.ok) return { ok: false, error: columnsResult.error, code: 'validation' };

  const duplicate = await db.savedView.findFirst({
    where: { userId: input.userId, entityType: input.entityType, name },
    select: { id: true },
  });
  if (duplicate) {
    return {
      ok: false,
      error: `A view named "${name}" already exists for ${input.entityType}.`,
      code: 'conflict',
    };
  }

  const view = await db.savedView.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      name,
      entityType: input.entityType,
      filters: JSON.stringify(filtersResult.filters),
      sortBy,
      sortDir,
      columns: JSON.stringify(columnsResult.columns),
      isShared: input.isShared ?? false,
      createdBy: input.createdBy ?? input.userId,
    },
  });
  return { ok: true, view };
}

/**
 * Own views + views shared into the user's org scope.
 */
export async function listSavedViews(params: {
  userId: string;
  orgId?: string | null;
  entityType?: string;
}) {
  const where: Record<string, unknown> = {
    OR: [{ userId: params.userId }],
  };
  if (params.orgId) {
    (where.OR as unknown[]).push({ isShared: true, orgId: params.orgId });
  }
  if (params.entityType) {
    where.entityType = params.entityType;
  }
  return db.savedView.findMany({
    where,
    orderBy: { createdAt: 'desc' as const },
  });
}

export async function updateSavedView(
  input: UpdateSavedViewInput
): Promise<SavedViewResult<{ view: SavedViewRecord }>> {
  const existing = await db.savedView.findFirst({
    where: { id: input.viewId, userId: input.userId },
  });
  if (!existing) {
    return {
      ok: false,
      error: 'Saved view not found (only its owner can update it).',
      code: 'not_found',
    };
  }
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) return { ok: false, error: 'View name cannot be empty.', code: 'validation' };
    data.name = name;
  }
  if (input.filters !== undefined) {
    const filtersResult = validateViewFilters(existing.entityType, input.filters);
    if (!filtersResult.ok) return { ok: false, error: filtersResult.error, code: 'validation' };
    data.filters = JSON.stringify(filtersResult.filters);
  }
  if (input.sortBy !== undefined) {
    if (!validateSortBy(existing.entityType, input.sortBy)) {
      return {
        ok: false,
        error: `sortBy "${input.sortBy}" is not allowed for ${existing.entityType} views.`,
        code: 'validation',
      };
    }
    data.sortBy = input.sortBy;
  }
  if (input.sortDir !== undefined) {
    if (input.sortDir !== 'asc' && input.sortDir !== 'desc') {
      return { ok: false, error: 'sortDir must be "asc" or "desc".', code: 'validation' };
    }
    data.sortDir = input.sortDir;
  }
  if (input.columns !== undefined) {
    const columnsResult = validateColumns(existing.entityType, input.columns);
    if (!columnsResult.ok) return { ok: false, error: columnsResult.error, code: 'validation' };
    data.columns = JSON.stringify(columnsResult.columns);
  }
  if (input.isShared !== undefined) {
    data.isShared = Boolean(input.isShared);
  }
  if (Object.keys(data).length === 0) {
    return { ok: false, error: 'Nothing to update.', code: 'validation' };
  }
  const view = await db.savedView.update({ where: { id: existing.id }, data });
  return { ok: true, view };
}

export async function deleteSavedView(
  viewId: string,
  userId: string
): Promise<SavedViewResult<{ deleted: boolean }>> {
  const existing = await db.savedView.findFirst({
    where: { id: viewId, userId },
    select: { id: true },
  });
  if (!existing) {
    return {
      ok: false,
      error: 'Saved view not found (only its owner can delete it).',
      code: 'not_found',
    };
  }
  await db.savedView.delete({ where: { id: existing.id } });
  return { ok: true, deleted: true };
}

/**
 * Resolve a saved view into a structured query description the lead
 * list path can consume. The description is re-validated at read time
 * against the whitelist (defense in depth) and is never SQL.
 */
export async function applySavedView(
  viewId: string,
  userId: string
): Promise<SavedViewResult<{ query: StructuredQueryDescription }>> {
  const view = await db.savedView.findFirst({
    where: { id: viewId, userId },
  });
  if (!view) {
    return {
      ok: false,
      error: 'Saved view not found (only its owner can apply it).',
      code: 'not_found',
    };
  }
  const filtersResult = validateViewFilters(view.entityType, parseJsonArray(view.filters));
  if (!filtersResult.ok) {
    // Stored filters were tampered with / drifted out of the whitelist.
    return {
      ok: false,
      error: `This saved view contains an invalid filter: ${filtersResult.error}`,
      code: 'validation',
    };
  }
  if (!validateSortBy(view.entityType, view.sortBy)) {
    return {
      ok: false,
      error: `This saved view sorts by a field that is no longer allowed ("${view.sortBy}").`,
      code: 'validation',
    };
  }
  const columnsResult = validateColumns(view.entityType, parseJsonArray(view.columns));
  if (!columnsResult.ok) {
    return {
      ok: false,
      error: `This saved view contains an unknown column: ${columnsResult.error}`,
      code: 'validation',
    };
  }
  const sortDir = view.sortDir === 'asc' ? 'asc' : 'desc';
  return {
    ok: true,
    query: {
      entityType: view.entityType,
      filters: filtersResult.filters,
      sortBy: view.sortBy,
      sortDir,
      columns: columnsResult.columns,
    },
  };
}
