// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Custom Object Records + Filters (NEW-11)
// Covers: the per-type value validation matrix, required enforcement,
// unknown-key rejection, the record permission model (member writes
// own only; admin/owner write any; viewer read-only; read-all),
// update merge semantics, the safe filter builder's type-aware
// operator matrix, pagination bounds and the bounded filtered scan.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    customObject: { findFirst: vi.fn(), findMany: vi.fn() },
    customObjectField: { findMany: vi.fn() },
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
  createRecord,
  updateRecord,
  deleteRecord,
  listRecords,
  validateRecordValues,
} from '@/lib/custom-objects/record-service';
import { buildRecordFilters } from '@/lib/custom-objects/query';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');

const object = (overrides: Record<string, unknown> = {}) => ({
  id: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  apiName: 'job_postings',
  label: 'Job Posting',
  labelPlural: 'Job Postings',
  primaryField: 'title',
  isActive: true,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const fieldDefs = [
  { apiName: 'title', label: 'Title', fieldType: 'text', options: '[]', isRequired: true, validation: '{}' },
  { apiName: 'openings', label: 'Openings', fieldType: 'number', options: '[]', isRequired: false, validation: '{"min":0,"max":100}' },
  { apiName: 'posted_on', label: 'Posted on', fieldType: 'date', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'remote', label: 'Remote', fieldType: 'boolean', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'contact_email', label: 'Contact email', fieldType: 'email', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'apply_url', label: 'Apply URL', fieldType: 'url', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'seniority', label: 'Seniority', fieldType: 'select', options: '["junior","mid","senior"]', isRequired: false, validation: '{}' },
  { apiName: 'benefits', label: 'Benefits', fieldType: 'multiselect', options: '["health","pto","equity"]', isRequired: false, validation: '{}' },
  { apiName: 'code', label: 'Code', fieldType: 'text', options: '[]', isRequired: false, validation: '{"pattern":"^[A-Z]{3}$"}' },
  { apiName: 'summary', label: 'Summary', fieldType: 'text', options: '[]', isRequired: false, validation: '{"min":2,"max":20}' },
];

const baseRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'rec-1',
  objectId: 'obj-1',
  userId: 'member-1',
  orgId: 'org-1',
  dataValues: JSON.stringify({ title: 'Backend Engineer' }),
  createdBy: 'member-1',
  updatedBy: null,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const validValues = (overrides: Record<string, unknown> = {}) => ({
  title: 'Backend Engineer',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customObject.findFirst.mockResolvedValue(object());
  mockDb.customObjectField.findMany.mockResolvedValue(fieldDefs);
  mockDb.customObjectRecord.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseRecord(),
    ...data,
  }));
  mockDb.customObjectRecord.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseRecord(),
    ...data,
  }));
  mockDb.customObjectRecord.count.mockResolvedValue(0);
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.customObjectRecord.findFirst.mockResolvedValue(null);
  mockDb.auditLog.create.mockResolvedValue({});
});

// ── createRecord: per-type validation matrix ────────────────────────

describe('createRecord value validation matrix', () => {
  const create = (dataValues: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
    createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues,
      ...overrides,
    });

  it('accepts a fully valid record across every field type', async () => {
    const res = await create(
      validValues({
        openings: 3,
        posted_on: '2026-02-01',
        remote: true,
        contact_email: 'jobs@example.com',
        apply_url: 'https://example.com/apply',
        seniority: 'senior',
        benefits: ['health', 'pto'],
        code: 'ABC',
        summary: 'Solid role',
      })
    );
    expect(res.ok).toBe(true);
  });

  it('text: rejects non-strings and values over 10k characters', async () => {
    expect((await create(validValues({ openings: 'nope' }))).ok).toBe(false);
    const longTitle = await create(validValues({ title: 'x'.repeat(10_001) }));
    expect(longTitle.ok).toBe(false);
    expect((await create(validValues({ title: 'x'.repeat(10_000) }))).ok).toBe(true);
  });

  it('number: accepts finite numbers, rejects non-finite ones', async () => {
    expect((await create(validValues({ openings: 5 }))).ok).toBe(true);
    expect((await create(validValues({ openings: 'abc' }))).ok).toBe(false);
    expect((await create(validValues({ openings: Infinity }))).ok).toBe(false);
    expect((await create(validValues({ openings: NaN }))).ok).toBe(false);
  });

  it('number: enforces validation min/max from the field definition', async () => {
    expect((await create(validValues({ openings: -1 }))).ok).toBe(false);
    expect((await create(validValues({ openings: 101 }))).ok).toBe(false);
    expect((await create(validValues({ openings: 100 }))).ok).toBe(true);
  });

  it('date: accepts ISO dates, rejects non-ISO strings', async () => {
    expect((await create(validValues({ posted_on: '2026-02-01T10:00:00Z' }))).ok).toBe(true);
    expect((await create(validValues({ posted_on: 'Feb 1 2026' }))).ok).toBe(false);
  });

  it('boolean: accepts booleans and the true/false strings, rejects anything else', async () => {
    expect((await create(validValues({ remote: false }))).ok).toBe(true);
    expect((await create(validValues({ remote: 'true' }))).ok).toBe(true);
    expect((await create(validValues({ remote: 'yes' }))).ok).toBe(false);
  });

  it('email: enforces the email format', async () => {
    expect((await create(validValues({ contact_email: 'a@b.co' }))).ok).toBe(true);
    expect((await create(validValues({ contact_email: 'not-an-email' }))).ok).toBe(false);
  });

  it('url: only http(s) URLs are accepted', async () => {
    expect((await create(validValues({ apply_url: 'http://example.com' }))).ok).toBe(true);
    expect((await create(validValues({ apply_url: 'ftp://example.com' }))).ok).toBe(false);
  });

  it('select: value must be a defined option', async () => {
    expect((await create(validValues({ seniority: 'mid' }))).ok).toBe(true);
    const res = await create(validValues({ seniority: 'principal' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('not one of the defined options');
  });

  it('multiselect: must be an array whose values are all defined options', async () => {
    expect((await create(validValues({ benefits: ['health'] }))).ok).toBe(true);
    expect((await create(validValues({ benefits: 'health' }))).ok).toBe(false);
    expect((await create(validValues({ benefits: ['health', 'snacks'] }))).ok).toBe(false);
  });

  it('text pattern validation rule is enforced (code must match ^[A-Z]{3}$)', async () => {
    expect((await create(validValues({ code: 'XYZ' }))).ok).toBe(true);
    expect((await create(validValues({ code: 'xyz' }))).ok).toBe(false);
  });

  it('text length bounds from validation min/max are enforced', async () => {
    expect((await create(validValues({ summary: 'ab' }))).ok).toBe(true);
    expect((await create(validValues({ summary: 'a' }))).ok).toBe(false);
    expect((await create(validValues({ summary: 'a'.repeat(21) }))).ok).toBe(false);
  });

  it('rejects unknown field keys with the defined-field list', async () => {
    const res = await create(validValues({ hacker_field: 1 }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Unknown field "hacker_field"');
  });

  it('enforces required fields (missing, null and empty string all fail)', async () => {
    expect((await create({ openings: 2 })).ok).toBe(false);
    expect((await create({ title: null, openings: 2 })).ok).toBe(false);
    expect((await create({ title: '   ', openings: 2 })).ok).toBe(false);
  });

  it('stores only validated values and omits optional blanks', async () => {
    await create(validValues({ openings: 3 }));
    const data = mockDb.customObjectRecord.create.mock.calls[0][0].data;
    const stored = JSON.parse(data.dataValues);
    expect(stored.title).toBe('Backend Engineer');
    expect(stored.openings).toBe(3);
    expect(Object.keys(stored)).not.toContain('summary');
    expect(data.orgId).toBe('org-1');
    expect(data.createdBy).toBe('member-1');
  });
});

// ── validateRecordValues (pure helper) ───────────────────────────────

describe('validateRecordValues (pure)', () => {
  it('rejects a non-object dataValues payload', () => {
    expect(validateRecordValues(fieldDefs, 'nope' as unknown as Record<string, unknown>).ok).toBe(false);
    expect(validateRecordValues(fieldDefs, [] as unknown as Record<string, unknown>).ok).toBe(false);
  });
});

// ── Record permissions ──────────────────────────────────────────────

describe('record permission model', () => {
  it('member creates their own record (createdBy = actor)', async () => {
    const res = await createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: validValues(),
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customObjectRecord.create.mock.calls[0][0].data;
    expect(data.createdBy).toBe('member-1');
    expect(data.userId).toBe('member-1');
  });

  it('viewer is read-only (create rejected with honest error)', async () => {
    const res = await createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'viewer-1',
      actorRole: 'viewer',
      dataValues: validValues(),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('read-only');
    }
  });

  it('member cannot update another member\'s record', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ createdBy: 'other-member', userId: 'other-member', id: 'rec-9' })
    );
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-9',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { title: 'Changed' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('records they created');
    }
    expect(mockDb.customObjectRecord.update).not.toHaveBeenCalled();
  });

  it('member can update their own record; updatedBy is tracked', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(baseRecord());
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { title: 'Updated title' },
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customObjectRecord.update.mock.calls[0][0].data;
    expect(data.updatedBy).toBe('member-1');
  });

  it('admin can update any member\'s record', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ createdBy: 'other-member', userId: 'other-member' })
    );
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'admin-1',
      actorRole: 'admin',
      dataValues: { title: 'Admin edit' },
    });
    expect(res.ok).toBe(true);
  });

  it('owner can update any member\'s record', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ createdBy: 'other-member', userId: 'other-member' })
    );
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'owner-1',
      actorRole: 'owner',
      dataValues: { title: 'Owner edit' },
    });
    expect(res.ok).toBe(true);
  });

  it('member cannot delete another member\'s record; the creator can delete their own', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ createdBy: 'other-member', userId: 'other-member' })
    );
    const denied = await deleteRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
    });
    expect(denied.ok).toBe(false);

    mockDb.customObjectRecord.findFirst.mockResolvedValue(baseRecord());
    const allowed = await deleteRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
    });
    expect(allowed.ok).toBe(true);
    expect(mockDb.customObjectRecord.delete).toHaveBeenCalledWith({ where: { id: 'rec-1' } });
  });

  it('read-all: every workspace role (incl. viewer) can list and read records', async () => {
    mockDb.customObjectRecord.count.mockResolvedValue(1);
    mockDb.customObjectRecord.findMany.mockResolvedValue([baseRecord()]);
    const list = await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'viewer-1',
    });
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.records).toHaveLength(1);
      // dataValues are returned parsed, never as raw JSON strings
      expect(list.records[0].dataValues).toEqual({ title: 'Backend Engineer' });
    }
  });

  it('writes to an archived object are rejected honestly', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(object({ isActive: false }));
    const res = await createRecord({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: validValues(),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('archived');
  });

  it('update merges the patch onto stored values and re-validates the whole map', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ dataValues: JSON.stringify({ title: 'Old', openings: 5 }) })
    );
    // Patch only the date; the required title survives via the merge.
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { posted_on: '2026-03-01' },
    });
    expect(res.ok).toBe(true);
    const stored = JSON.parse(mockDb.customObjectRecord.update.mock.calls[0][0].data.dataValues);
    expect(stored.title).toBe('Old');
    expect(stored.posted_on).toBe('2026-03-01');
    expect(stored.openings).toBe(5);
  });

  it('update re-runs full validation: an invalid patch is rejected', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(
      baseRecord({ dataValues: JSON.stringify({ title: 'Old', openings: 5 }) })
    );
    const res = await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { openings: 999 }, // violates max: 100
    });
    expect(res.ok).toBe(false);
    expect(mockDb.customObjectRecord.update).not.toHaveBeenCalled();
  });

  it('tenant isolation: record lookups are always scoped to objectId + orgId', async () => {
    mockDb.customObjectRecord.findFirst.mockResolvedValue(baseRecord());
    await updateRecord({
      objectId: 'obj-1',
      recordId: 'rec-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'member-1',
      actorRole: 'member',
      dataValues: { title: 'Scoped' },
    });
    const where = mockDb.customObjectRecord.findFirst.mock.calls[0][0].where;
    expect(where.objectId).toBe('obj-1');
    expect(where.orgId).toBe('org-1');
    expect(where.id).toBe('rec-1');
  });

  it('tenant isolation: personal scope filters records by userId', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(object({ orgId: null, userId: 'user-1' }));
    mockDb.customObjectRecord.count.mockResolvedValue(0);
    await listRecords({ objectId: 'obj-1', userId: 'user-1', orgId: null, actorId: 'user-1' });
    const where = mockDb.customObjectRecord.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.orgId).toBeUndefined();
  });
});

// ── Filter builder matrix (query.ts) ────────────────────────────────

describe('buildRecordFilters (type-aware operator matrix)', () => {
  const defs = fieldDefs.map((f) => ({ apiName: f.apiName, fieldType: f.fieldType }));

  it('rejects unknown filter fields', () => {
    const res = buildRecordFilters(defs, [{ field: 'ghost', op: 'eq', value: 1 }]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Unknown filter field "ghost"');
  });

  it('rejects unsupported operators (boolean gt, select ne, multiselect eq)', () => {
    expect(buildRecordFilters(defs, [{ field: 'remote', op: 'gt', value: true }]).ok).toBe(false);
    expect(buildRecordFilters(defs, [{ field: 'seniority', op: 'ne', value: 'junior' }]).ok).toBe(false);
    expect(buildRecordFilters(defs, [{ field: 'benefits', op: 'eq', value: 'health' }]).ok).toBe(false);
  });

  it('boolean and select support eq; multiselect supports contains', () => {
    expect(buildRecordFilters(defs, [{ field: 'remote', op: 'eq', value: true }]).ok).toBe(true);
    expect(buildRecordFilters(defs, [{ field: 'seniority', op: 'eq', value: 'senior' }]).ok).toBe(true);
    expect(buildRecordFilters(defs, [{ field: 'benefits', op: 'contains', value: 'pto' }]).ok).toBe(true);
  });

  it('number comparisons are numeric and type-checked', () => {
    expect(buildRecordFilters(defs, [{ field: 'openings', op: 'gt', value: 'abc' }]).ok).toBe(false);
    const built = buildRecordFilters(defs, [{ field: 'openings', op: 'gte', value: '3' }]);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.predicate({ openings: 3 })).toBe(true);
      expect(built.predicate({ openings: 2 })).toBe(false);
    }
  });

  it('date comparisons use ISO string ordering', () => {
    const built = buildRecordFilters(defs, [{ field: 'posted_on', op: 'gt', value: '2026-01-15' }]);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.predicate({ posted_on: '2026-02-01' })).toBe(true);
      expect(built.predicate({ posted_on: '2026-01-01' })).toBe(false);
    }
  });

  it('text contains matches substrings; missing values never match', () => {
    const built = buildRecordFilters(defs, [{ field: 'title', op: 'contains', value: 'Engineer' }]);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.predicate({ title: 'Backend Engineer' })).toBe(true);
      expect(built.predicate({ title: 'Designer' })).toBe(false);
      expect(built.predicate({})).toBe(false);
    }
  });

  it('"in" works for arrays of strings / numbers and is rejected otherwise', () => {
    expect(buildRecordFilters(defs, [{ field: 'title', op: 'in', value: ['A', 'B'] }]).ok).toBe(true);
    expect(buildRecordFilters(defs, [{ field: 'openings', op: 'in', value: [1, 2] }]).ok).toBe(true);
    expect(buildRecordFilters(defs, [{ field: 'openings', op: 'in', value: '1' }]).ok).toBe(false);
    const built = buildRecordFilters(defs, [{ field: 'openings', op: 'in', value: [1, 2] }]);
    if (built.ok) {
      expect(built.predicate({ openings: 2 })).toBe(true);
      expect(built.predicate({ openings: 3 })).toBe(false);
    }
  });

  it('multiple filters are AND-composed', () => {
    const built = buildRecordFilters(defs, [
      { field: 'openings', op: 'lte', value: 5 },
      { field: 'remote', op: 'eq', value: true },
    ]);
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.predicate({ openings: 3, remote: true })).toBe(true);
      expect(built.predicate({ openings: 3, remote: false })).toBe(false);
    }
  });

  it('rejects a non-array filters input', () => {
    const res = buildRecordFilters(defs, 'nope' as unknown as never);
    expect(res.ok).toBe(false);
  });
});

// ── listRecords: pagination bounds + bounded filtered scan ─────────

describe('listRecords pagination and bounded scan', () => {
  it('bounds limit to 1-100 with a default of 20', async () => {
    await listRecords({ objectId: 'obj-1', userId: 'owner-1', orgId: 'org-1', actorId: 'm' });
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].take).toBe(20);

    await listRecords({ objectId: 'obj-1', userId: 'owner-1', orgId: 'org-1', actorId: 'm', limit: '250' });
    expect(mockDb.customObjectRecord.findMany.mock.calls[1][0].take).toBe(100);

    await listRecords({ objectId: 'obj-1', userId: 'owner-1', orgId: 'org-1', actorId: 'm', limit: 0 });
    expect(mockDb.customObjectRecord.findMany.mock.calls[2][0].take).toBe(1);
  });

  it('applies the offset and sorts by createdAt desc by default', async () => {
    await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      offset: '40',
      limit: 10,
    });
    const args = mockDb.customObjectRecord.findMany.mock.calls[0][0];
    expect(args.skip).toBe(40);
    expect(args.take).toBe(10);
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
  });

  it('sorts by updatedAt asc when requested', async () => {
    await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      sortBy: 'updatedAt',
      sortDir: 'asc',
    });
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].orderBy).toEqual({ updatedAt: 'asc' });
  });

  it('with filters: scans bounded (take = MAX_FILTER_SCAN + 1), filters in memory, paginates after', async () => {
    const rows = [
      baseRecord({ id: 'r1', dataValues: JSON.stringify({ title: 'Engineer', openings: 1 }) }),
      baseRecord({ id: 'r2', dataValues: JSON.stringify({ title: 'Engineer', openings: 9 }) }),
      baseRecord({ id: 'r3', dataValues: JSON.stringify({ title: 'Designer', openings: 5 }) }),
    ];
    mockDb.customObjectRecord.findMany.mockResolvedValue(rows);
    const res = await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      filters: [
        { field: 'title', op: 'eq', value: 'Engineer' },
        { field: 'openings', op: 'lte', value: 5 },
      ],
      limit: 10,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.total).toBe(1); // r1 only
      expect(res.records.map((r) => r.id)).toEqual(['r1']);
    }
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].take).toBe(10_001);
  });

  it('with filters: refuses honestly when the object exceeds the bounded scan cap', async () => {
    const rows = Array.from({ length: 10_001 }, (_, i) => ({
      ...baseRecord({ id: `r${i}`, dataValues: JSON.stringify({ title: 'row', openings: i }) }),
    }));
    mockDb.customObjectRecord.findMany.mockResolvedValue(rows);
    const res = await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      filters: [{ field: 'openings', op: 'gt', value: 1 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('too_large');
      expect(res.error).toContain('10000');
    }
  });

  it('with filters: unknown field errors from the builder propagate', async () => {
    const res = await listRecords({
      objectId: 'obj-1',
      userId: 'owner-1',
      orgId: 'org-1',
      actorId: 'm',
      filters: [{ field: 'ghost', op: 'eq', value: 1 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('Unknown filter field');
  });

  it('unknown object id is a 404-style not_found', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(null);
    const res = await listRecords({ objectId: 'nope', userId: 'owner-1', orgId: 'org-1', actorId: 'm' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});
