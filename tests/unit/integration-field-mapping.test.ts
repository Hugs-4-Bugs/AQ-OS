// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Integration Field Mapping (NEW-08)
// Covers: all 7 transforms (with edge cases), whitelist enforcement,
// validateMappings (duplicate targets, unknown transform, non-whitelisted
// target, empty source, non-array input) and mapRecord dropping
// unmapped/non-whitelisted fields.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';

import {
  applyTransform,
  mapRecord,
  validateMappings,
  TARGET_FIELD_WHITELIST,
  FIELD_TRANSFORMS,
  type FieldMapping,
} from '@/lib/integrations/field-mapping-service';

describe('TARGET_FIELD_WHITELIST', () => {
  it('contains exactly the safe Lead fields', () => {
    expect([...TARGET_FIELD_WHITELIST].sort()).toEqual(
      ['businessName', 'city', 'country', 'email', 'niche', 'notes', 'ownerName', 'phone', 'website'].sort()
    );
  });

  it('does not include internal or protected Lead columns', () => {
    const asList = TARGET_FIELD_WHITELIST as readonly string[];
    for (const forbidden of ['id', 'userId', 'orgId', 'stage', 'source', 'tags', 'replyScore', 'createdAt']) {
      expect(asList).not.toContain(forbidden);
    }
  });

  it('exposes exactly 7 transforms', () => {
    expect([...FIELD_TRANSFORMS]).toHaveLength(7);
  });
});

describe('applyTransform — the 7 pure transforms', () => {
  it('identity returns the value unchanged', () => {
    expect(applyTransform('Acme', 'identity')).toBe('Acme');
    expect(applyTransform(42, 'identity')).toBe(42);
    expect(applyTransform(null, 'identity')).toBeNull();
  });

  it('trim removes surrounding whitespace', () => {
    expect(applyTransform('  Acme  ', 'trim')).toBe('Acme');
    expect(applyTransform('\t\nx', 'trim')).toBe('x');
    expect(applyTransform(7, 'trim')).toBe(7); // non-strings pass through
  });

  it('lowercase lowercases strings only', () => {
    expect(applyTransform('ACME Corp', 'lowercase')).toBe('acme corp');
    expect(applyTransform(5, 'lowercase')).toBe(5);
  });

  it('uppercase uppercases strings only', () => {
    expect(applyTransform('acme corp', 'uppercase')).toBe('ACME CORP');
    expect(applyTransform('', 'uppercase')).toBe('');
  });

  it('titlecase capitalizes each word and lowercases the rest', () => {
    expect(applyTransform('acme corp solutions', 'titlecase')).toBe('Acme Corp Solutions');
    expect(applyTransform('MIXED case WORDS', 'titlecase')).toBe('Mixed Case Words');
    expect(applyTransform('single', 'titlecase')).toBe('Single');
  });

  it('number_coerce coerces numeric strings', () => {
    expect(applyTransform('42', 'number_coerce')).toBe(42);
    expect(applyTransform(' 3.14 ', 'number_coerce')).toBe(3.14);
    expect(applyTransform('-7', 'number_coerce')).toBe(-7);
  });

  it('number_coerce returns null for non-numeric input', () => {
    expect(applyTransform('abc', 'number_coerce')).toBeNull();
    expect(applyTransform('', 'number_coerce')).toBeNull();
    expect(applyTransform('   ', 'number_coerce')).toBeNull();
    expect(applyTransform('12abc', 'number_coerce')).toBeNull();
    expect(applyTransform(Number.NaN, 'number_coerce')).toBeNull();
    expect(applyTransform(null, 'number_coerce')).toBeNull();
    expect(applyTransform(undefined, 'number_coerce')).toBeNull();
  });

  it('number_coerce passes finite numbers through', () => {
    expect(applyTransform(5, 'number_coerce')).toBe(5);
    expect(applyTransform(2.5, 'number_coerce')).toBe(2.5);
  });

  it('date_to_iso converts date-parseable strings to ISO', () => {
    expect(applyTransform('2026-01-15T10:30:00Z', 'date_to_iso')).toBe('2026-01-15T10:30:00.000Z');
    expect(applyTransform('2026-01-15', 'date_to_iso')).toBe('2026-01-15T00:00:00.000Z');
  });

  it('date_to_iso returns null for unparseable dates', () => {
    expect(applyTransform('not a date', 'date_to_iso')).toBeNull();
    expect(applyTransform('', 'date_to_iso')).toBeNull();
    expect(applyTransform(null, 'date_to_iso')).toBeNull();
  });

  it('date_to_iso accepts Date instances', () => {
    const date = new Date('2026-03-01T00:00:00Z');
    expect(applyTransform(date, 'date_to_iso')).toBe('2026-03-01T00:00:00.000Z');
  });

  it('throws an honest error for an unknown transform', () => {
    expect(() => applyTransform('x', 'evil_transform' as never)).toThrowError(/Unknown field transform/);
  });
});

describe('validateMappings', () => {
  it('accepts valid mappings', () => {
    const result = validateMappings([
      { source: 'Company Name', target: 'businessName', transform: 'trim' },
      { source: 'E-mail', target: 'email', transform: 'lowercase' },
    ]);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('rejects duplicate targets', () => {
    const result = validateMappings([
      { source: 'company', target: 'businessName', transform: 'identity' },
      { source: 'name2', target: 'businessName', transform: 'identity' },
    ]);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('duplicate target "businessName"');
  });

  it('rejects unknown transforms', () => {
    const result = validateMappings([
      { source: 'company', target: 'businessName', transform: 'evil' as never },
    ]);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('transform "evil" is unknown');
  });

  it('rejects non-whitelisted targets with the allowed list in the error', () => {
    for (const forbidden of ['stage', 'userId', 'replyScore', 'tags']) {
      const result = validateMappings([{ source: 's', target: forbidden, transform: 'identity' }]);
      expect(result.valid).toBe(false);
      expect(result.errors.join(' ')).toContain(`not an allowed Lead field`);
      expect(result.errors.join(' ')).toContain('businessName');
    }
  });

  it('rejects empty sources', () => {
    const result = validateMappings([{ source: '   ', target: 'email', transform: 'identity' }]);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('source must be a non-empty string');
  });

  it('rejects non-array input honestly', () => {
    const result = validateMappings({ nope: true });
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('fieldMappings must be a JSON array');
  });

  it('collects multiple errors at once', () => {
    const result = validateMappings([
      { source: '', target: 'stage', transform: 'nope' },
      { source: 'ok', target: 'email', transform: 'identity' },
      { source: 'dup', target: 'email', transform: 'identity' },
    ]);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4); // empty source, bad target, bad transform, dup target
  });
});

describe('mapRecord', () => {
  const mappings: FieldMapping[] = [
    { source: 'Company Name', target: 'businessName', transform: 'trim' },
    { source: 'E-mail', target: 'email', transform: 'lowercase' },
    { source: 'City', target: 'city', transform: 'titlecase' },
  ];

  it('applies transforms and returns only the mapped fields', () => {
    const result = mapRecord(
      { 'Company Name': '  Acme  ', 'E-mail': 'INFO@ACME.COM', City: 'san francisco' },
      mappings
    );
    expect(result).toEqual({ businessName: 'Acme', email: 'info@acme.com', city: 'San Francisco' });
  });

  it('never passes through unmapped external fields', () => {
    const result = mapRecord(
      { 'Company Name': 'Acme', internalScore: 99, stage: 'qualified', userId: 'evil' },
      mappings
    );
    expect(Object.keys(result)).toEqual(['businessName']);
    expect(result).not.toHaveProperty('internalScore');
    expect(result).not.toHaveProperty('stage');
  });

  it('omits fields whose source key is missing', () => {
    const result = mapRecord({ 'Company Name': 'Acme' }, mappings);
    expect(result).toEqual({ businessName: 'Acme' });
  });

  it('omits fields whose transform yields null (failed coercion writes nothing)', () => {
    const result = mapRecord(
      { 'Company Name': 'Acme', 'E-mail': 'not-an-email', City: '' },
      [
        ...mappings,
        { source: 'Rating', target: 'notes', transform: 'number_coerce' },
      ]
    );
    // notes omitted (coercion failed); city '' passes through as empty string
    expect(result).toEqual({ businessName: 'Acme', email: 'not-an-email', city: '' });
    expect(result).not.toHaveProperty('notes');
  });

  it('never writes a non-whitelisted target even if validation was bypassed', () => {
    const result = mapRecord(
      { hack: 'x' },
      [
        { source: 'hack', target: 'stage', transform: 'identity' },
        { source: 'hack', target: 'userId', transform: 'identity' },
      ]
    );
    expect(result).toEqual({});
  });

  it('handles empty external data honestly', () => {
    expect(mapRecord({}, mappings)).toEqual({});
    expect(mapRecord({} as Record<string, unknown>, [])).toEqual({});
  });

  it('keeps number_coerce results as numbers in the mapped output', () => {
    const result = mapRecord(
      { employees: '42' },
      [{ source: 'employees', target: 'notes', transform: 'number_coerce' }]
    );
    expect(result.notes).toBe(42);
  });
});
