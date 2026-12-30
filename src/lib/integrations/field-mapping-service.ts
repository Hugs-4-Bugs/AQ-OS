// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Field Mapping Service (NEW-08)
//
// Pure functions that translate external records into local Lead fields.
//
// Safety model:
//   - TARGET_FIELD_WHITELIST is the ONLY set of Lead fields a mapping may
//     write. Mapping to anything else is a validation error. This is what
//     keeps a misconfigured (or malicious) mapping away from internal Lead
//     columns (stage, scores, ids, ownership…).
//   - mapRecord never passes through unmapped fields: the result contains
//     ONLY whitelisted targets that were explicitly mapped.
//   - Transforms are pure and total: a failing coercion yields null and the
//     field is then omitted from the mapped record (a failed transform
//     must never write garbage into a lead).
// ═══════════════════════════════════════════════════════════════════

/** The only Lead fields external mappings may write to. */
export const TARGET_FIELD_WHITELIST = [
  'businessName',
  'website',
  'email',
  'phone',
  'city',
  'country',
  'niche',
  'ownerName',
  'notes',
] as const;

export type TargetLeadField = (typeof TARGET_FIELD_WHITELIST)[number];

const TARGET_FIELD_SET = new Set<string>(TARGET_FIELD_WHITELIST);

export const FIELD_TRANSFORMS = [
  'identity',
  'trim',
  'lowercase',
  'uppercase',
  'titlecase',
  'number_coerce',
  'date_to_iso',
] as const;

export type FieldTransform = (typeof FIELD_TRANSFORMS)[number];

export interface FieldMapping {
  /** Key in the external record's data object. */
  source: string;
  /** Whitelisted Lead field. */
  target: TargetLeadField | string;
  transform: FieldTransform;
}

export interface MappingValidationResult {
  valid: boolean;
  errors: string[];
}

// ── Transforms (pure) ─────────────────────────────────────────────

/**
 * Apply a single transform to a value. Pure: no side effects, no throws
 * for data problems (invalid coercions return null); unknown transforms
 * throw (they indicate a configuration error, not a data error).
 */
export function applyTransform(value: unknown, transform: FieldTransform): unknown {
  switch (transform) {
    case 'identity':
      return value;
    case 'trim':
      return typeof value === 'string' ? value.trim() : value;
    case 'lowercase':
      return typeof value === 'string' ? value.toLowerCase() : value;
    case 'uppercase':
      return typeof value === 'string' ? value.toUpperCase() : value;
    case 'titlecase':
      return typeof value === 'string'
        ? value.replace(/\w\S*/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
        : value;
    case 'number_coerce': {
      if (typeof value === 'number') return Number.isFinite(value) ? value : null;
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value.trim());
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    }
    case 'date_to_iso': {
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
      }
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = new Date(value.trim());
        return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
      }
      return null;
    }
    default:
      throw new Error(`Unknown field transform: ${String(transform)}`);
  }
}

// ── Validation ─────────────────────────────────────────────────────

export function validateMappings(mappings: unknown): MappingValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(mappings)) {
    return { valid: false, errors: ['fieldMappings must be a JSON array of { source, target, transform } objects'] };
  }
  const seenTargets = new Map<string, number>();
  mappings.forEach((entry, index) => {
    const where = `mapping #${index + 1}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${where}: must be an object with source, target and transform`);
      return;
    }
    const mapping = entry as Partial<FieldMapping>;
    if (typeof mapping.source !== 'string' || mapping.source.trim() === '') {
      errors.push(`${where}: source must be a non-empty string`);
    }
    if (typeof mapping.target !== 'string' || mapping.target.trim() === '') {
      errors.push(`${where}: target must be a non-empty string`);
    } else if (!TARGET_FIELD_SET.has(mapping.target)) {
      errors.push(
        `${where}: target "${mapping.target}" is not an allowed Lead field. Allowed fields: ${TARGET_FIELD_WHITELIST.join(', ')}`
      );
    }
    if (typeof mapping.transform !== 'string' || !FIELD_TRANSFORMS.includes(mapping.transform as FieldTransform)) {
      errors.push(
        `${where}: transform "${String(mapping.transform)}" is unknown. Valid transforms: ${FIELD_TRANSFORMS.join(', ')}`
      );
    }
    if (typeof mapping.target === 'string' && mapping.target.trim() !== '') {
      const previous = seenTargets.get(mapping.target);
      if (previous !== undefined) {
        errors.push(`${where}: duplicate target "${mapping.target}" (already mapped by mapping #${previous})`);
      } else {
        seenTargets.set(mapping.target, index + 1);
      }
    }
  });
  return { valid: errors.length === 0, errors };
}

// ── Mapping (pure) ────────────────────────────────────────────────

/**
 * Map one external record's data through the mappings. Returns ONLY
 * whitelisted fields that were explicitly mapped; unmapped fields never
 * pass through. A missing source key or a transform that yields null
 * omits the target field entirely (nothing is ever cleared implicitly).
 */
export function mapRecord(
  externalData: Record<string, unknown>,
  mappings: FieldMapping[]
): Partial<Record<TargetLeadField, string | number>> {
  if (!externalData || typeof externalData !== 'object') {
    return {};
  }
  const result: Partial<Record<TargetLeadField, string | number>> = {};
  for (const mapping of mappings) {
    if (!TARGET_FIELD_SET.has(mapping.target)) {
      // Defensive: validation should have caught this. Never write a
      // non-whitelisted field even if a caller bypassed validation.
      continue;
    }
    if (!(mapping.source in externalData)) {
      continue;
    }
    const transformed = applyTransform(externalData[mapping.source], mapping.transform);
    if (transformed === null || transformed === undefined) {
      continue;
    }
    result[mapping.target as TargetLeadField] = transformed as string | number;
  }
  return result;
}
