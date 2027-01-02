// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Custom Object Record Filter Builder (NEW-11)
//
// SAFE BY CONSTRUCTION: custom object record values live in a JSON
// text column (dataValues), so filtering NEVER builds raw SQL. This
// module compiles a validated filter list into an in-memory predicate
// that is applied to already-parsed dataValues of records fetched for
// ONE object. Unknown fields and type-incompatible operators are
// rejected up front.
//
// Bounded-scan contract (see record-service.listRecords): when filters
// are present, the service loads at most MAX_FILTER_SCAN records of the
// object (a single-object, tenant-scoped query), applies this predicate
// in memory, then sorts and paginates. Pagination is capped at 100 rows
// per page. Records missing a filtered field value never match.
// ═══════════════════════════════════════════════════════════════════

// ── Vocabulary ──────────────────────────────────────────────────────

export const RECORD_FILTER_OPS = [
  'eq',
  'ne',
  'contains',
  'gt',
  'lt',
  'gte',
  'lte',
  'in',
] as const;
export type RecordFilterOp = (typeof RECORD_FILTER_OPS)[number];

export interface RecordFilter {
  field: string;
  op: RecordFilterOp;
  value: unknown;
}

/** Minimal field definition shape needed to compile filters. */
export interface FilterableFieldDef {
  apiName: string;
  fieldType: string;
}

export type FilterBuildResultCode = 'validation' | 'invalid_input';

export type FilterBuildResult =
  | { ok: true; predicate: (dataValues: Record<string, unknown>) => boolean }
  | { ok: false; error: string; code: FilterBuildResultCode };

/**
 * Type-aware operator matrix. Each field type may only use the
 * operators that are meaningful (and safe) for its value domain.
 */
export const ALLOWED_OPS_BY_TYPE: Readonly<Record<string, readonly RecordFilterOp[]>> = {
  text: ['eq', 'ne', 'contains', 'in'],
  email: ['eq', 'ne', 'contains', 'in'],
  url: ['eq', 'ne', 'contains', 'in'],
  number: ['eq', 'ne', 'gt', 'lt', 'gte', 'lte', 'in'],
  date: ['eq', 'ne', 'gt', 'lt', 'gte', 'lte', 'in'],
  boolean: ['eq'],
  select: ['eq'],
  multiselect: ['contains'],
};

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;

type Predicate = (dataValues: Record<string, unknown>) => boolean;

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asIsoDate(value: unknown): string | null {
  if (typeof value === 'string' && ISO_DATE_REGEX.test(value.trim())) return value.trim();
  return null;
}

function asBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

/**
 * Compile ONE validated filter into a predicate over parsed dataValues.
 * The field's stored value is never coerced — only the filter value is
 * normalized, so records with malformed stored values simply do not
 * match instead of throwing.
 */
function compileFilter(
  field: FilterableFieldDef,
  op: RecordFilterOp,
  rawValue: unknown
): { predicate: Predicate } | { error: string } {
  const key = field.apiName;

  switch (field.fieldType) {
    case 'text':
    case 'email':
    case 'url': {
      if (op === 'in') {
        if (!Array.isArray(rawValue) || rawValue.some((v) => typeof v !== 'string')) {
          return { error: `Filter on "${key}" with op "in" requires an array of strings.` };
        }
        const values = rawValue as string[];
        return {
          predicate: (d) => {
            const v = d[key];
            return typeof v === 'string' && values.includes(v);
          },
        };
      }
      if (typeof rawValue !== 'string') {
        return { error: `Filter on "${key}" with op "${op}" requires a string value.` };
      }
      if (op === 'contains') {
        return { predicate: (d) => typeof d[key] === 'string' && (d[key] as string).includes(rawValue) };
      }
      if (op === 'eq') return { predicate: (d) => d[key] === rawValue };
      return { predicate: (d) => typeof d[key] === 'string' && (d[key] as string) !== rawValue };
    }

    case 'number': {
      if (op === 'in') {
        if (!Array.isArray(rawValue) || rawValue.length === 0) {
          return { error: `Filter on "${key}" with op "in" requires a non-empty array of numbers.` };
        }
        const numbers = rawValue.map(asFiniteNumber);
        if (numbers.some((n) => n === null)) {
          return { error: `Filter on "${key}" with op "in" requires an array of finite numbers.` };
        }
        const set = new Set(numbers as number[]);
        return { predicate: (d) => typeof d[key] === 'number' && set.has(d[key] as number) };
      }
      const filterValue = asFiniteNumber(rawValue);
      if (filterValue === null) {
        return { error: `Filter on "${key}" with op "${op}" requires a finite number value.` };
      }
      return {
        predicate: (d) => {
          const v = d[key];
          if (typeof v !== 'number' || !Number.isFinite(v)) return false;
          switch (op) {
            case 'eq': return v === filterValue;
            case 'ne': return v !== filterValue;
            case 'gt': return v > filterValue;
            case 'lt': return v < filterValue;
            case 'gte': return v >= filterValue;
            case 'lte': return v <= filterValue;
            default: return false;
          }
        },
      };
    }

    case 'date': {
      const filterValue = asIsoDate(rawValue);
      if (filterValue === null) {
        return { error: `Filter on "${key}" with op "${op}" requires an ISO date string (YYYY-MM-DD or full ISO 8601).` };
      }
      if (op === 'in') {
        if (!Array.isArray(rawValue) || rawValue.length === 0) {
          return { error: `Filter on "${key}" with op "in" requires a non-empty array of ISO date strings.` };
        }
        const dates = rawValue.map(asIsoDate);
        if (dates.some((d) => d === null)) {
          return { error: `Filter on "${key}" with op "in" requires an array of ISO date strings.` };
        }
        const set = new Set(dates as string[]);
        return { predicate: (d) => typeof d[key] === 'string' && set.has(d[key] as string) };
      }
      // ISO 8601 strings compare chronologically as plain strings.
      return {
        predicate: (d) => {
          const v = d[key];
          if (typeof v !== 'string' || !ISO_DATE_REGEX.test(v)) return false;
          switch (op) {
            case 'eq': return v === filterValue;
            case 'ne': return v !== filterValue;
            case 'gt': return v > filterValue;
            case 'lt': return v < filterValue;
            case 'gte': return v >= filterValue;
            case 'lte': return v <= filterValue;
            default: return false;
          }
        },
      };
    }

    case 'boolean': {
      // boolean fields support eq only.
      const filterValue = asBoolean(rawValue);
      if (filterValue === null) {
        return { error: `Filter on "${key}" requires a boolean value (true/false) with op "eq".` };
      }
      return { predicate: (d) => d[key] === filterValue };
    }

    case 'select': {
      // select fields support eq only.
      if (typeof rawValue !== 'string') {
        return { error: `Filter on "${key}" requires a string option value with op "eq".` };
      }
      return { predicate: (d) => d[key] === rawValue };
    }

    case 'multiselect': {
      // multiselect fields support contains only.
      if (typeof rawValue !== 'string') {
        return { error: `Filter on "${key}" requires a string option value with op "contains".` };
      }
      return {
        predicate: (d) => {
          const v = d[key];
          return Array.isArray(v) && v.includes(rawValue);
        },
      };
    }

    default:
      return { error: `Field "${key}" has unsupported fieldType "${field.fieldType}" for filtering.` };
  }
}

/**
 * Build an in-memory predicate for one object's records.
 *
 * - Every filter field must exist in fieldDefs (unknown fields are
 *   rejected — no filtering on arbitrary keys).
 * - Every op must be allowed for the field's type (see matrix above).
 * - The returned predicate is AND-composed across filters and applied
 *   to parsed dataValues; missing values never match.
 */
export function buildRecordFilters(
  fieldDefs: FilterableFieldDef[],
  filters: RecordFilter[]
): FilterBuildResult {
  if (!Array.isArray(filters)) {
    return { ok: false, error: 'filters must be an array of { field, op, value }.', code: 'invalid_input' };
  }
  const byName = new Map(fieldDefs.map((f) => [f.apiName, f]));
  const predicates: Predicate[] = [];

  for (const filter of filters) {
    if (!filter || typeof filter !== 'object') {
      return { ok: false, error: 'Each filter must be an object with field, op and value.', code: 'invalid_input' };
    }
    const field = byName.get(filter.field);
    if (!field) {
      return {
        ok: false,
        error: `Unknown filter field "${filter.field}". It must be a defined field of this object.`,
        code: 'validation',
      };
    }
    const allowed = ALLOWED_OPS_BY_TYPE[field.fieldType] ?? [];
    if (!RECORD_FILTER_OPS.includes(filter.op)) {
      return {
        ok: false,
        error: `Unsupported filter op "${String(filter.op)}". Allowed: ${RECORD_FILTER_OPS.join(', ')}.`,
        code: 'invalid_input',
      };
    }
    if (!allowed.includes(filter.op)) {
      return {
        ok: false,
        error: `Op "${filter.op}" is not allowed for ${field.fieldType} field "${field.apiName}" (allowed: ${allowed.join(', ')}).`,
        code: 'validation',
      };
    }
    const compiled = compileFilter(field, filter.op, filter.value);
    if ('error' in compiled) {
      return { ok: false, error: compiled.error, code: 'validation' };
    }
    predicates.push(compiled.predicate);
  }

  return {
    ok: true,
    predicate: (dataValues) => predicates.every((p) => p(dataValues)),
  };
}
