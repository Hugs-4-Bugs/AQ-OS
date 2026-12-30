// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Custom Field Service (NEW-05)
// Covers: apiName validation, immutable apiName, the fieldType value
// validation matrix, select/multiselect options, value upsert with
// tenant scope, soft deactivation.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    customFieldDefinition: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    customFieldValue: {
      upsert: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
    lead: { findFirst: vi.fn() },
    company: { findFirst: vi.fn() },
    deal: { findFirst: vi.fn() },
  },
}));

import {
  createCustomFieldDefinition,
  updateCustomFieldDefinition,
  deactivateCustomFieldDefinition,
  setCustomFieldValue,
  getEntityFields,
  validateCustomFieldValue,
  API_NAME_REGEX,
} from '@/lib/crm/custom-field-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const baseDefinition = (overrides: Record<string, unknown> = {}) => ({
  id: 'def-1',
  userId: 'user-1',
  orgId: null,
  entityType: 'lead',
  apiName: 'priority',
  label: 'Priority',
  fieldType: 'text',
  options: '[]',
  description: null,
  isActive: true,
  createdBy: 'user-1',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customFieldDefinition.findFirst.mockResolvedValue(null);
  mockDb.customFieldDefinition.findMany.mockResolvedValue([]);
  mockDb.customFieldDefinition.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseDefinition(data)
  );
  mockDb.customFieldDefinition.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseDefinition(data)
  );
  mockDb.customFieldValue.upsert.mockImplementation(
    async ({ create }: { create: Record<string, unknown> }) => ({ id: 'val-1', ...create })
  );
  mockDb.customFieldValue.findFirst.mockResolvedValue(null);
  mockDb.customFieldValue.findMany.mockResolvedValue([]);
  mockDb.lead.findFirst.mockResolvedValue({ id: 'lead-1' });
  mockDb.company.findFirst.mockResolvedValue(null);
  mockDb.deal.findFirst.mockResolvedValue(null);
});

describe('apiName validation', () => {
  it('rejects apiNames that do not match the pattern', async () => {
    for (const bad of ['1abc', 'UpperCase', 'has-dash', 'has space', 'x'.repeat(41), '']) {
      const res = await createCustomFieldDefinition({
        userId: 'user-1',
        entityType: 'lead',
        apiName: bad,
        label: 'L',
        fieldType: 'text',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('validation');
    }
    expect(mockDb.customFieldDefinition.create).not.toHaveBeenCalled();
  });

  it('accepts a valid apiName and stores it trimmed', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: ' deal_priority_2 ',
      label: 'Deal Priority',
      fieldType: 'text',
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customFieldDefinition.create.mock.calls[0][0].data;
    expect(data.apiName).toBe('deal_priority_2');
    expect(API_NAME_REGEX.test('deal_priority_2')).toBe(true);
  });
});

describe('createCustomFieldDefinition validation', () => {
  it('rejects invalid entityType', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'pizza',
      apiName: 'okname',
      label: 'L',
      fieldType: 'text',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('entityType must be one of');
  });

  it('rejects invalid fieldType', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'okname',
      label: 'L',
      fieldType: 'datetime',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('fieldType must be one of');
  });

  it('requires at least one option for select/multiselect', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'select',
      options: [],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('at least one option');
    }
  });

  it('rejects non-string and duplicate options', async () => {
    const bad = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'select',
      options: ['gold', 42],
    });
    expect(bad.ok).toBe(false);

    const dupe = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'multiselect',
      options: ['gold', 'gold'],
    });
    expect(dupe.ok).toBe(false);
  });

  it('rejects options on non-select types', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'notes2',
      label: 'Notes',
      fieldType: 'text',
      options: ['a'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('only allowed for select');
  });

  it('stores select options as JSON', async () => {
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'select',
      options: ['gold', 'silver'],
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customFieldDefinition.create.mock.calls[0][0].data;
    expect(data.options).toBe(JSON.stringify(['gold', 'silver']));
  });

  it('rejects a duplicate apiName in the same scope (tenant-scoped check)', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(baseDefinition());
    const res = await createCustomFieldDefinition({
      userId: 'user-1',
      orgId: null,
      entityType: 'lead',
      apiName: 'priority',
      label: 'Other label',
      fieldType: 'text',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.customFieldDefinition.create).not.toHaveBeenCalled();
    const where = mockDb.customFieldDefinition.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'user-1', orgId: null, entityType: 'lead', apiName: 'priority' });
  });
});

describe('updateCustomFieldDefinition (apiName immutable)', () => {
  it('never writes apiName on update — the service has no apiName input', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(baseDefinition());
    const res = await updateCustomFieldDefinition({
      definitionId: 'def-1',
      userId: 'user-1',
      label: 'New Label',
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customFieldDefinition.update.mock.calls[0][0].data;
    expect(Object.keys(data)).toEqual(['label']);
    expect(data.apiName).toBeUndefined();
    // The returned definition still carries the original apiName.
    if (res.ok) expect(res.definition.apiName).toBe('priority');
  });

  it('rejects an update on a definition owned by another user', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(null);
    const res = await updateCustomFieldDefinition({
      definitionId: 'def-1',
      userId: 'user-2',
      label: 'X',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('deactivateCustomFieldDefinition (soft)', () => {
  it('sets isActive=false and keeps the row', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(baseDefinition());
    const res = await deactivateCustomFieldDefinition('def-1', 'user-1');
    expect(res.ok).toBe(true);
    const args = mockDb.customFieldDefinition.update.mock.calls[0][0];
    expect(args.data).toEqual({ isActive: false });
    if (res.ok) expect(res.definition.isActive).toBe(false);
  });

  it('not_found for another user definition', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(null);
    const res = await deactivateCustomFieldDefinition('def-1', 'user-2');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('validateCustomFieldValue (fieldType matrix)', () => {
  it('text accepts any string; rejects non-strings', () => {
    expect(validateCustomFieldValue('text', 'hello', []).ok).toBe(true);
    expect(validateCustomFieldValue('text', 5, []).ok).toBe(false);
  });

  it('number parses numeric strings, rejects non-finite', () => {
    expect((validateCustomFieldValue('number', '42', []) as { normalized?: string }).normalized).toBe('42');
    expect((validateCustomFieldValue('number', 3.5, []) as { normalized?: string }).normalized).toBe('3.5');
    expect(validateCustomFieldValue('number', 'not-a-number', []).ok).toBe(false);
    expect(validateCustomFieldValue('number', 'Infinity', []).ok).toBe(false);
  });

  it('date accepts ISO dates, rejects others', () => {
    expect(validateCustomFieldValue('date', '2026-01-15', []).ok).toBe(true);
    expect(validateCustomFieldValue('date', '2026-01-15T10:00:00Z', []).ok).toBe(true);
    expect(validateCustomFieldValue('date', '15/01/2026', []).ok).toBe(false);
    expect(validateCustomFieldValue('date', 'yesterday', []).ok).toBe(false);
  });

  it('boolean accepts true/false (string or boolean forms)', () => {
    expect((validateCustomFieldValue('boolean', 'true', []) as { normalized?: string }).normalized).toBe('true');
    expect((validateCustomFieldValue('boolean', false, []) as { normalized?: string }).normalized).toBe('false');
    expect(validateCustomFieldValue('boolean', 'yes', []).ok).toBe(false);
  });

  it('url requires http(s)://', () => {
    expect(validateCustomFieldValue('url', 'https://acme.com', []).ok).toBe(true);
    expect(validateCustomFieldValue('url', 'acme.com', []).ok).toBe(false);
    expect(validateCustomFieldValue('url', 'ftp://acme.com', []).ok).toBe(false);
  });

  it('email validates the shape', () => {
    expect(validateCustomFieldValue('email', 'a@b.co', []).ok).toBe(true);
    expect(validateCustomFieldValue('email', 'nope', []).ok).toBe(false);
    expect(validateCustomFieldValue('email', 'a@b', []).ok).toBe(false);
  });

  it('select must choose from the options', () => {
    const options = ['gold', 'silver'];
    expect(validateCustomFieldValue('select', 'gold', options).ok).toBe(true);
    expect(validateCustomFieldValue('select', 'bronze', options).ok).toBe(false);
  });

  it('multiselect must be a subset of the options', () => {
    const options = ['gold', 'silver', 'bronze'];
    const ok = validateCustomFieldValue('multiselect', ['gold', 'silver'], options);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.normalized).toBe(JSON.stringify(['gold', 'silver']));
    expect(validateCustomFieldValue('multiselect', ['gold', 'platinum'], options).ok).toBe(false);
    expect(validateCustomFieldValue('multiselect', 'gold', options).ok).toBe(false);
  });

  it('null/empty clears the value for every type', () => {
    for (const fieldType of ['text', 'number', 'select']) {
      const res = validateCustomFieldValue(fieldType, null, []);
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.normalized).toBeNull();
    }
  });
});

describe('setCustomFieldValue', () => {
  it('upserts a validated value with tenant scope', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(
      baseDefinition({ fieldType: 'select', options: '["gold","silver"]' })
    );
    const res = await setCustomFieldValue({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-1',
      apiName: 'priority',
      value: 'gold',
    });
    expect(res.ok).toBe(true);
    const defWhere = mockDb.customFieldDefinition.findFirst.mock.calls[0][0].where;
    expect(defWhere).toEqual({
      userId: 'user-1',
      entityType: 'lead',
      apiName: 'priority',
      isActive: true,
    });
    // Entity ownership is tenant-checked before the write.
    const leadWhere = mockDb.lead.findFirst.mock.calls[0][0].where;
    expect(leadWhere).toEqual({ id: 'lead-1', userId: 'user-1' });
    const upsertArgs = mockDb.customFieldValue.upsert.mock.calls[0][0];
    expect(upsertArgs.where).toEqual({
      definitionId_entityId: { definitionId: 'def-1', entityId: 'lead-1' },
    });
    expect(upsertArgs.create.value).toBe('gold');
  });

  it('rejects a value that fails fieldType validation (honest error)', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(
      baseDefinition({ fieldType: 'number' })
    );
    const res = await setCustomFieldValue({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-1',
      apiName: 'priority',
      value: 'not-a-number',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('finite number');
    expect(mockDb.customFieldValue.upsert).not.toHaveBeenCalled();
  });

  it('not_found when no ACTIVE definition exists for the user', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(null);
    const res = await setCustomFieldValue({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-1',
      apiName: 'ghost',
      value: 'x',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('not_found when the target entity is not owned by the user', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(baseDefinition());
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await setCustomFieldValue({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-9',
      apiName: 'priority',
      value: 'x',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('not_found');
      expect(res.error).toContain('not found in your workspace');
    }
    expect(mockDb.customFieldValue.upsert).not.toHaveBeenCalled();
  });

  it('multiselect values are stored as JSON strings', async () => {
    mockDb.customFieldDefinition.findFirst.mockResolvedValueOnce(
      baseDefinition({ fieldType: 'multiselect', options: '["a","b"]' })
    );
    const res = await setCustomFieldValue({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-1',
      apiName: 'priority',
      value: ['a', 'b'],
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customFieldValue.upsert.mock.calls[0][0].create.value).toBe('["a","b"]');
  });
});

describe('getEntityFields', () => {
  it('joins active definitions with their stored values', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ id: 'lead-1' });
    mockDb.customFieldDefinition.findMany.mockResolvedValueOnce([
      baseDefinition({ id: 'def-1', apiName: 'priority' }),
      baseDefinition({ id: 'def-2', apiName: 'tier', fieldType: 'select', options: '["gold"]' }),
    ]);
    mockDb.customFieldValue.findMany.mockResolvedValueOnce([
      { definitionId: 'def-1', entityId: 'lead-1', value: 'high' },
    ]);
    const res = await getEntityFields({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-1',
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const fields = res.fields as { definition: { id: string }; value: string | null }[];
      expect(fields).toHaveLength(2);
      expect(fields[0].value).toBe('high');
      expect(fields[1].value).toBeNull();
    }
    const valueWhere = mockDb.customFieldValue.findMany.mock.calls[0][0].where;
    expect(valueWhere.entityId).toBe('lead-1');
    expect(valueWhere.definitionId).toEqual({ in: ['def-1', 'def-2'] });
  });

  it('not_found when the entity is not owned by the user', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await getEntityFields({
      userId: 'user-1',
      entityType: 'lead',
      entityId: 'lead-9',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects an invalid entityType', async () => {
    const res = await getEntityFields({
      userId: 'user-1',
      entityType: 'pizza',
      entityId: 'lead-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});
