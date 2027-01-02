// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Custom Object Definitions (NEW-11)
// Covers: the DDL permission matrix, apiName rules (regex, reserved
// core-model words, derivation, per-scope uniqueness), field-definition
// validation, immutability guards (object apiName; field apiName and
// fieldType once records exist), the required-field-on-nonempty-object
// rejection, the delete guard + force-archive path, guarded field
// removal, and audit writes.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    customObject: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
    },
    customObjectField: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    customObjectRecord: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
      delete: vi.fn(),
    },
    auditLog: { create: vi.fn() },
  },
}));

import {
  createCustomObject,
  updateCustomObject,
  deleteCustomObject,
  addCustomObjectField,
  updateCustomObjectField,
  removeCustomObjectField,
  validateFieldDefinition,
  deriveApiNameFromLabelPlural,
  resolveWorkspaceActor,
} from '@/lib/custom-objects/custom-object-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');

const baseObject = (overrides: Record<string, unknown> = {}) => ({
  id: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  apiName: 'job_postings',
  label: 'Job Posting',
  labelPlural: 'Job Postings',
  description: null,
  primaryField: 'title',
  isActive: true,
  createdBy: 'actor-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const baseField = (overrides: Record<string, unknown> = {}) => ({
  id: 'field-1',
  objectId: 'obj-1',
  apiName: 'title',
  label: 'Title',
  fieldType: 'text',
  options: '[]',
  isRequired: true,
  validation: '{}',
  createdAt: now,
  ...overrides,
});

const validCreate = (overrides: Record<string, unknown> = {}) => ({
  userId: 'owner-1',
  orgId: 'org-1',
  actorId: 'actor-1',
  actorRole: 'owner',
  label: 'Job Posting',
  labelPlural: 'Job Postings',
  fields: [{ apiName: 'title', label: 'Title', fieldType: 'text', isRequired: true }],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customObject.findFirst.mockResolvedValue(null);
  mockDb.customObject.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseObject(),
    ...data,
  }));
  mockDb.customObject.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseObject(),
    ...data,
  }));
  mockDb.customObject.delete.mockResolvedValue(baseObject());
  mockDb.customObjectField.findFirst.mockResolvedValue(null);
  mockDb.customObjectField.findMany.mockResolvedValue([baseField()]);
  mockDb.customObjectField.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseField(),
    ...data,
  }));
  mockDb.customObjectField.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseField(),
    ...data,
  }));
  mockDb.customObjectField.delete.mockResolvedValue(baseField());
  mockDb.customObjectField.deleteMany.mockResolvedValue({ count: 1 });
  mockDb.customObjectField.count.mockResolvedValue(1);
  mockDb.customObjectRecord.count.mockResolvedValue(0);
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.auditLog.create.mockResolvedValue({});
});

// ── DDL permission matrix ───────────────────────────────────────────

describe('DDL permission matrix (owner/admin allowed, member/viewer rejected)', () => {
  it('allows the workspace owner to create an object (org scope)', async () => {
    const res = await createCustomObject(validCreate({ actorRole: 'owner' }));
    expect(res.ok).toBe(true);
    expect(mockDb.customObject.create).toHaveBeenCalled();
  });

  it('allows a workspace admin to create an object (org scope)', async () => {
    const res = await createCustomObject(validCreate({ actorRole: 'admin' }));
    expect(res.ok).toBe(true);
  });

  it('rejects a member with a 403-style honest error (org scope)', async () => {
    const res = await createCustomObject(validCreate({ actorRole: 'member' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('owners and admins');
    }
    expect(mockDb.customObject.create).not.toHaveBeenCalled();
  });

  it('rejects a viewer with a 403-style honest error (org scope)', async () => {
    const res = await createCustomObject(validCreate({ actorRole: 'viewer' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('allows personal objects where the creating user is the implicit owner', async () => {
    const res = await createCustomObject(
      validCreate({ userId: 'user-1', orgId: null, actorId: 'user-1', actorRole: 'owner' })
    );
    expect(res.ok).toBe(true);
  });

  it('rejects another user managing a personal object they do not own', async () => {
    const res = await createCustomObject(
      validCreate({ userId: 'user-1', orgId: null, actorId: 'intruder-1', actorRole: 'admin' })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('resolveWorkspaceActor maps no-org users to personal owner scope', async () => {
    const res = await resolveWorkspaceActor({ id: 'user-1', orgId: null });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.actorRole).toBe('owner');
      expect(res.scope).toEqual({ userId: 'user-1', orgId: null });
    }
  });

  it('resolveWorkspaceActor resolves org scope to the org owner + membership role', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-9' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role: 'admin' });
    const res = await resolveWorkspaceActor({ id: 'user-1', orgId: 'org-9' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.scope).toEqual({ userId: 'owner-9', orgId: 'org-9' });
      expect(res.actorRole).toBe('admin');
    }
  });
});

// ── apiName rules ───────────────────────────────────────────────────

describe('object apiName rules', () => {
  it('derives a valid apiName from labelPlural when none is provided', async () => {
    const res = await createCustomObject(validCreate());
    expect(res.ok).toBe(true);
    expect(mockDb.customObject.create.mock.calls[0][0].data.apiName).toBe('job_postings');
  });

  it('rejects an apiName that violates the regex', async () => {
    const res = await createCustomObject(validCreate({ apiName: 'Job Postings!' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('rejects a single-character apiName (min length 2)', async () => {
    const res = await createCustomObject(validCreate({ apiName: 'j' }));
    expect(res.ok).toBe(false);
  });

  it('rejects every reserved core-model apiName', async () => {
    for (const reserved of ['lead', 'leads', 'company', 'companies', 'deal', 'deals', 'task', 'tasks', 'user', 'users', 'meeting', 'meetings']) {
      const res = await createCustomObject(validCreate({ apiName: reserved }));
      expect(res.ok, `apiName "${reserved}" must be rejected`).toBe(false);
      if (!res.ok) expect(res.error).toContain('reserved');
    }
  });

  it('rejects an apiName already used in the same scope (uniqueness)', async () => {
    mockDb.customObject.findFirst.mockResolvedValue({ id: 'existing' });
    const res = await createCustomObject(validCreate());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('asks honestly for an apiName when labelPlural cannot produce one', async () => {
    const res = await createCustomObject(validCreate({ labelPlural: '123 456' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('apiName');
  });

  it('deriveApiNameFromLabelPlural normalizes separators', () => {
    expect(deriveApiNameFromLabelPlural('Job Postings')).toBe('job_postings');
    expect(deriveApiNameFromLabelPlural('  Event--Speakers  ')).toBe('event_speakers');
    expect(deriveApiNameFromLabelPlural('9 Deals')).toBeNull();
  });
});

// ── Field definition validation ────────────────────────────────────

describe('field definition validation', () => {
  it('rejects a bad field apiName', () => {
    const res = validateFieldDefinition({ apiName: 'Bad-Name', label: 'L', fieldType: 'text' });
    expect(res.ok).toBe(false);
  });

  it('rejects an unknown fieldType', () => {
    const res = validateFieldDefinition({ apiName: 'ok_name', label: 'L', fieldType: 'geometry' });
    expect(res.ok).toBe(false);
  });

  it('rejects select/multiselect fields with no options', () => {
    expect(validateFieldDefinition({ apiName: 'tier', label: 'Tier', fieldType: 'select' }).ok).toBe(false);
    expect(
      validateFieldDefinition({ apiName: 'tags', label: 'Tags', fieldType: 'multiselect', options: [] }).ok
    ).toBe(false);
  });

  it('accepts select fields with options and stores them as JSON', () => {
    const res = validateFieldDefinition({
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'select',
      options: ['gold', 'silver'],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.field!.options).toBe(JSON.stringify(['gold', 'silver']));
  });

  it('rejects options on non-select field types', () => {
    const res = validateFieldDefinition({
      apiName: 'size',
      label: 'Size',
      fieldType: 'number',
      options: ['1'],
    });
    expect(res.ok).toBe(false);
  });

  it('rejects validation rules on select/multiselect/boolean fields', () => {
    const res = validateFieldDefinition({
      apiName: 'tier',
      label: 'Tier',
      fieldType: 'select',
      options: ['a'],
      validation: { min: 1 },
    });
    expect(res.ok).toBe(false);
  });

  it('rejects non-numeric min/max for number fields and bad pattern regexes', () => {
    expect(
      validateFieldDefinition({ apiName: 'count', label: 'Count', fieldType: 'number', validation: { min: 'low' } }).ok
    ).toBe(false);
    expect(
      validateFieldDefinition({ apiName: 'code', label: 'Code', fieldType: 'text', validation: { pattern: '(' } }).ok
    ).toBe(false);
  });

  it('rejects pattern rules on number and date fields', () => {
    expect(
      validateFieldDefinition({ apiName: 'count', label: 'Count', fieldType: 'number', validation: { pattern: '^1$' } }).ok
    ).toBe(false);
    expect(
      validateFieldDefinition({ apiName: 'day', label: 'Day', fieldType: 'date', validation: { pattern: '^1$' } }).ok
    ).toBe(false);
  });

  it('rejects min > max', () => {
    const res = validateFieldDefinition({
      apiName: 'count',
      label: 'Count',
      fieldType: 'number',
      validation: { min: 10, max: 1 },
    });
    expect(res.ok).toBe(false);
  });

  it('requires at least 1 field and rejects more than 50 fields', async () => {
    expect((await createCustomObject(validCreate({ fields: [] }))).ok).toBe(false);
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({
      apiName: `field_${i}`,
      label: `F${i}`,
      fieldType: 'text',
    }));
    const res = await createCustomObject(validCreate({ fields: fiftyOne }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('50');
  });

  it('rejects duplicate field apiNames in one create request', async () => {
    const res = await createCustomObject(
      validCreate({
        fields: [
          { apiName: 'title', label: 'Title', fieldType: 'text' },
          { apiName: 'title', label: 'Title again', fieldType: 'text' },
        ],
      })
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Duplicate');
  });
});

// ── updateCustomObject ──────────────────────────────────────────────

describe('updateCustomObject', () => {
  beforeEach(() => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
    mockDb.customObjectField.findFirst.mockResolvedValue(baseField());
  });

  it('rejects apiName changes (immutable stable key)', async () => {
    const res = await updateCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      apiName: 'renamed',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('immutable');
    expect(mockDb.customObject.update).not.toHaveBeenCalled();
  });

  it('updates label, description, primaryField and isActive', async () => {
    const res = await updateCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'admin',
      label: 'Posting',
      description: 'desc',
      primaryField: 'title',
      isActive: false,
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customObject.update.mock.calls[0][0].data;
    expect(data.label).toBe('Posting');
    expect(data.isActive).toBe(false);
  });

  it('rejects a primaryField that is not a defined field', async () => {
    mockDb.customObjectField.findFirst.mockResolvedValue(null);
    const res = await updateCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      primaryField: 'ghost',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('primaryField');
  });

  it('rejects an empty update', async () => {
    const res = await updateCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(false);
  });

  it('rejects a member from updating definitions', async () => {
    const res = await updateCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'member',
      label: 'Nope',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });
});

// ── deleteCustomObject guard + force archive ───────────────────────

describe('deleteCustomObject (guarded)', () => {
  beforeEach(() => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
  });

  it('rejects delete when records exist, with the honest archive guidance', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(7);
    const res = await deleteCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('7 record');
      expect(res.error).toContain('force');
      expect(res.error).toContain('archive');
    }
    expect(mockDb.customObject.delete).not.toHaveBeenCalled();
  });

  it('archives (isActive=false) instead of deleting when force=true and records exist', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(7);
    const res = await deleteCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      force: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.archived).toBe(true);
      expect(res.deleted).toBeUndefined();
    }
    expect(mockDb.customObject.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isActive: false } })
    );
    expect(mockDb.customObject.delete).not.toHaveBeenCalled();
  });

  it('hard deletes (fields first) only when the object is empty', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(0);
    const res = await deleteCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.deleted).toBe(true);
    expect(mockDb.customObjectField.deleteMany).toHaveBeenCalledWith({
      where: { objectId: 'obj-1' },
    });
    expect(mockDb.customObject.delete).toHaveBeenCalledWith({ where: { id: 'obj-1' } });
  });
});

// ── addCustomObjectField guard ──────────────────────────────────────

describe('addCustomObjectField (guarded)', () => {
  beforeEach(() => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
  });

  it('rejects a REQUIRED field on an object that already has records', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(12);
    const res = await addCustomObjectField({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      field: { apiName: 'salary', label: 'Salary', fieldType: 'number', isRequired: true },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('REQUIRED');
      expect(res.error).toContain('12 record');
      expect(res.error).toContain('optional');
    }
    expect(mockDb.customObjectField.create).not.toHaveBeenCalled();
  });

  it('allows an optional field on an object that has records', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(12);
    const res = await addCustomObjectField({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      field: { apiName: 'salary', label: 'Salary', fieldType: 'number' },
    });
    expect(res.ok).toBe(true);
  });

  it('rejects a duplicate field apiName on the object', async () => {
    mockDb.customObjectField.findFirst.mockResolvedValue({ id: 'f-existing' });
    const res = await addCustomObjectField({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      field: { apiName: 'title', label: 'Title', fieldType: 'text' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });

  it('enforces the 50-field ceiling', async () => {
    mockDb.customObjectField.count.mockResolvedValue(50);
    const res = await addCustomObjectField({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      field: { apiName: 'one_too_many', label: 'Too many', fieldType: 'text' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('50');
  });
});

// ── updateCustomObjectField guards ──────────────────────────────────

describe('updateCustomObjectField (immutable once records exist)', () => {
  const selectField = () =>
    baseField({ apiName: 'tier', fieldType: 'select', options: '["gold","silver","bronze"]', isRequired: false });
  beforeEach(() => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
    // Load the field by id; apiName lookups (duplicate checks) miss honestly.
    mockDb.customObjectField.findFirst.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) => (where.id === 'field-1' ? selectField() : null)
    );
  });

  it('rejects an apiName change when records exist', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(3);
    const res = await updateCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      apiName: 'tier_renamed',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('immutable');
  });

  it('rejects a fieldType change when records exist', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(3);
    const res = await updateCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      fieldType: 'text',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('type is immutable');
  });

  it('allows an apiName change when the object has no records', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(0);
    const res = await updateCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      apiName: 'tier_renamed',
    });
    expect(res.ok).toBe(true);
  });

  it('rejects removing select options that records still use', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(2);
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      { dataValues: JSON.stringify({ tier: 'gold' }) },
      { dataValues: JSON.stringify({ tier: 'bronze' }) },
    ]);
    const res = await updateCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      options: ['gold'], // drops silver + bronze; bronze is still in use
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('bronze');
  });

  it('allows adding options without removing used ones', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(2);
    const res = await updateCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      options: ['gold', 'silver', 'bronze', 'platinum'],
    });
    expect(res.ok).toBe(true);
  });
});

// ── removeCustomObjectField guard ───────────────────────────────────

describe('removeCustomObjectField (guarded)', () => {
  beforeEach(() => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
    mockDb.customObjectField.findFirst.mockResolvedValue(
      baseField({ apiName: 'salary', isRequired: false })
    );
  });

  it('rejects removal while records hold a value for the field', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(5);
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      { dataValues: JSON.stringify({ title: 'a', salary: 100 }) },
      { dataValues: JSON.stringify({ title: 'b' }) }, // no value — fine
    ]);
    const res = await removeCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('1 of 5');
    }
    expect(mockDb.customObjectField.delete).not.toHaveBeenCalled();
  });

  it('allows removal when records exist but none hold a value', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(5);
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      { dataValues: JSON.stringify({ title: 'a' }) },
    ]);
    const res = await removeCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectField.delete).toHaveBeenCalled();
  });

  it('clears primaryField when the removed field was the display field', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(0);
    mockDb.customObjectField.findFirst.mockResolvedValue(
      baseField({ apiName: 'title', isRequired: false })
    );
    const res = await removeCustomObjectField({
      objectId: 'obj-1',
      fieldId: 'field-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.primaryFieldCleared).toBe(true);
    expect(mockDb.customObject.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { primaryField: null } })
    );
  });
});

// ── Audit ───────────────────────────────────────────────────────────

describe('audit writes', () => {
  it('writes a custom_object_created audit entry on create', async () => {
    await createCustomObject(validCreate());
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'custom_object_created',
          resource: 'custom_object',
        }),
      })
    );
  });

  it('writes a custom_object_archived entry on force-archive, not just on delete', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
    mockDb.customObjectRecord.count.mockResolvedValue(3);
    await deleteCustomObject({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      force: true,
    });
    const actions = mockDb.auditLog.create.mock.calls.map((c: [{ data: { action: string } }]) => c[0].data.action);
    expect(actions).toContain('custom_object_archived');
  });

  it('writes a custom_object_field_added entry when a field is added', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(baseObject());
    await addCustomObjectField({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'actor-1',
      actorRole: 'owner',
      field: { apiName: 'salary', label: 'Salary', fieldType: 'number' },
    });
    const actions = mockDb.auditLog.create.mock.calls.map((c: [{ data: { action: string } }]) => c[0].data.action);
    expect(actions).toContain('custom_object_field_added');
  });
});
