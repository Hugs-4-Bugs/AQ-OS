// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Business Units + Reporting (NEW-11 S5,
// issue #255). Covers: the unit DDL role matrix, the personal-scope
// refusal, unit-name conflicts, member management (active-OrgMember
// verification), the rollup ACCESS BOUNDARY (unit member vs other
// unit vs non-member viewer vs workspace-wide), honest aggregations
// (sum/avg with zero-division → null, breakdown incl. multiselect),
// the bounded scan refusal and unknown-field validation.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    businessUnit: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    businessUnitMember: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
    customObjectReport: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    customObject: { findFirst: vi.fn() },
    customObjectField: { findMany: vi.fn() },
    customObjectRecord: { findMany: vi.fn(), count: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import {
  createBusinessUnit,
  updateBusinessUnit,
  deleteBusinessUnit,
  addUnitMember,
  removeUnitMember,
  listUnitMembers,
  listBusinessUnits,
} from '@/lib/business-units/business-unit-service';
import {
  createReport,
  updateReport,
  listReports,
  computeUnitRollup,
} from '@/lib/business-units/report-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-06-01T00:00:00Z');

const ownerActor = { scope: { userId: 'owner-1', orgId: 'org-1' as string | null }, actorId: 'owner-1', actorRole: 'owner' };
const adminActor = { scope: { userId: 'owner-1', orgId: 'org-1' as string | null }, actorId: 'admin-1', actorRole: 'admin' };
const memberActor = { scope: { userId: 'owner-1', orgId: 'org-1' as string | null }, actorId: 'member-1', actorRole: 'member' };
const viewerActor = { scope: { userId: 'owner-1', orgId: 'org-1' as string | null }, actorId: 'viewer-1', actorRole: 'viewer' };
const personalActor = { scope: { userId: 'user-1', orgId: null as string | null }, actorId: 'user-1', actorRole: 'owner' };

const unitRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'unit-1',
  userId: 'owner-1',
  orgId: 'org-1',
  name: 'Pod A',
  description: null,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const fieldDefs = [
  { apiName: 'title', label: 'Title', fieldType: 'text', options: '[]', isRequired: true, validation: '{}' },
  { apiName: 'openings', label: 'Openings', fieldType: 'number', options: '[]', isRequired: false, validation: '{}' },
  { apiName: 'seniority', label: 'Seniority', fieldType: 'select', options: '["junior","senior"]', isRequired: false, validation: '{}' },
  { apiName: 'benefits', label: 'Benefits', fieldType: 'multiselect', options: '["health","pto","equity"]', isRequired: false, validation: '{}' },
];

const record = (id: string, dataValues: Record<string, unknown>, createdBy = 'member-1') => ({
  id,
  objectId: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  dataValues: JSON.stringify(dataValues),
  createdBy,
  updatedBy: null,
  createdAt: now,
  updatedAt: now,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.businessUnit.findFirst.mockResolvedValue(null);
  mockDb.businessUnit.findMany.mockResolvedValue([]);
  mockDb.businessUnit.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...unitRow(),
    ...data,
  }));
  mockDb.businessUnit.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...unitRow(),
    ...data,
  }));
  mockDb.businessUnit.delete.mockResolvedValue({});
  mockDb.businessUnitMember.findFirst.mockResolvedValue(null);
  mockDb.businessUnitMember.findMany.mockResolvedValue([]);
  mockDb.businessUnitMember.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'bum-1',
    ...data,
  }));
  mockDb.businessUnitMember.delete.mockResolvedValue({});
  mockDb.businessUnitMember.deleteMany.mockResolvedValue({ count: 0 });
  mockDb.customObjectReport.findFirst.mockResolvedValue(null);
  mockDb.customObjectReport.findMany.mockResolvedValue([]);
  mockDb.customObjectReport.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'rep-1',
    ...data,
  }));
  mockDb.customObjectReport.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: 'rep-1',
    name: 'Headcount',
    isShared: false,
    unitId: null,
    definition: '{}',
    ...data,
  }));
  mockDb.customObjectReport.updateMany.mockResolvedValue({ count: 0 });
  mockDb.customObjectReport.delete.mockResolvedValue({});
  mockDb.customObject.findFirst.mockResolvedValue({
    id: 'obj-1', userId: 'owner-1', orgId: 'org-1', apiName: 'job_postings', isActive: true,
  });
  mockDb.customObjectField.findMany.mockResolvedValue(fieldDefs);
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.customObjectRecord.count.mockResolvedValue(0);
  mockDb.orgMember.findFirst.mockResolvedValue(null);
  mockDb.auditLog.create.mockResolvedValue({});
});

// ── Unit DDL role matrix ────────────────────────────────────────────

describe('business unit DDL role matrix', () => {
  const create = (actor = ownerActor, name = 'Pod A') =>
    createBusinessUnit({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      name,
    });

  it('owner and admin can create; member and viewer are forbidden', async () => {
    expect((await create(ownerActor)).ok).toBe(true);
    expect((await create(adminActor, 'Pod B')).ok).toBe(true);
    const member = await create(memberActor);
    expect(member.ok).toBe(false);
    if (!member.ok) {
      expect(member.code).toBe('forbidden');
      expect(member.error).toContain('owners and admins');
    }
    expect((await create(viewerActor)).ok).toBe(false);
    expect(mockDb.businessUnit.create).toHaveBeenCalledTimes(2);
  });

  it('personal scope is refused: business units are a workspace capability', async () => {
    const res = await create(personalActor);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('business units are a workspace capability');
    }
    expect(mockDb.businessUnit.create).not.toHaveBeenCalled();
  });

  it('rejects invalid and conflicting names honestly', async () => {
    const blank = await create(ownerActor, '   ');
    expect(blank.ok).toBe(false);
    if (!blank.ok) expect(blank.code).toBe('validation');

    const long = await create(ownerActor, 'x'.repeat(101));
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.code).toBe('validation');

    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    const clash = await create(ownerActor, 'Pod A');
    expect(clash.ok).toBe(false);
    if (!clash.ok) {
      expect(clash.code).toBe('conflict');
      expect(clash.error).toContain('already exists');
    }
  });

  it('create/update/delete write the spec audit actions', async () => {
    await create(ownerActor);
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'business_unit_created')
    ).toBe(true);

    // Unit load hits the unit row; the name-clash probe returns null.
    mockDb.businessUnit.findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.name ? null : unitRow()
    );
    const updated = await updateBusinessUnit({
      userId: 'owner-1', orgId: 'org-1', actorId: 'admin-1', actorRole: 'admin',
      unitId: 'unit-1', name: 'Pod A2',
    });
    expect(updated.ok).toBe(true);
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'business_unit_updated')
    ).toBe(true);

    mockDb.customObjectReport.updateMany.mockResolvedValue({ count: 2 });
    const deleted = await deleteBusinessUnit({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner', unitId: 'unit-1',
    });
    expect(deleted.ok).toBe(true);
    if (deleted.ok) expect(deleted.reportsDetached).toBe(2);
    expect(mockDb.customObjectReport.updateMany).toHaveBeenCalledWith({
      where: { unitId: 'unit-1' },
      data: { unitId: null },
    });
    expect(mockDb.businessUnitMember.deleteMany).toHaveBeenCalledWith({ where: { unitId: 'unit-1' } });
    expect(mockDb.businessUnit.delete).toHaveBeenCalledWith({ where: { id: 'unit-1' } });
    const audit = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === 'business_unit_deleted'
    );
    expect(audit).toBeTruthy();
    expect(JSON.parse(audit![0].data.details)).toMatchObject({ reportsDetached: 2 });
  });

  it('members cannot update or delete units', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    const update = await updateBusinessUnit({
      userId: 'owner-1', orgId: 'org-1', actorId: 'member-1', actorRole: 'member',
      unitId: 'unit-1', name: 'Nope',
    });
    expect(update.ok).toBe(false);
    if (!update.ok) expect(update.code).toBe('forbidden');

    const remove = await deleteBusinessUnit({
      userId: 'owner-1', orgId: 'org-1', actorId: 'member-1', actorRole: 'member', unitId: 'unit-1',
    });
    expect(remove.ok).toBe(false);
    if (!remove.ok) expect(remove.code).toBe('forbidden');
  });

  it('listing units is refused in personal scope and returns them in workspace scope', async () => {
    const personal = await listBusinessUnits({ userId: 'user-1', orgId: null });
    expect(personal.ok).toBe(false);
    if (!personal.ok) expect(personal.error).toContain('workspace capability');

    mockDb.businessUnit.findMany.mockResolvedValue([unitRow()]);
    const res = await listBusinessUnits({ userId: 'owner-1', orgId: 'org-1' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.units).toHaveLength(1);
  });
});

// ── Unit member management ─────────────────────────────────────────

describe('unit member management', () => {
  beforeEach(() => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
  });

  const add = (actor = ownerActor, memberUserId = 'member-1', role?: string) =>
    addUnitMember({
      userId: actor.scope.userId, orgId: actor.scope.orgId,
      actorId: actor.actorId, actorRole: actor.actorRole,
      unitId: 'unit-1', memberUserId, role,
    });

  it('requires the target to be an ACTIVE OrgMember of the same org (cross-tenant refusal)', async () => {
    const res = await add(ownerActor, 'outsider-1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('not an active member');
    }
    expect(mockDb.businessUnitMember.create).not.toHaveBeenCalled();
  });

  it('owner/admin can add a verified member; member/viewer cannot', async () => {
    mockDb.orgMember.findFirst.mockResolvedValue({ id: 'om-1' });
    expect((await add(memberActor)).ok).toBe(false);
    expect((await add(viewerActor)).ok).toBe(false);

    const res = await add(adminActor, 'member-1', 'lead');
    expect(res.ok).toBe(true);
    const data = mockDb.businessUnitMember.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ unitId: 'unit-1', userId: 'member-1', role: 'lead' });
    const audit = mockDb.auditLog.create.mock.calls.find(
      (c: any[]) =>
        c[0].data.action === 'business_unit_updated' &&
        JSON.parse(c[0].data.details ?? '{}').change === 'member_added'
    );
    expect(audit).toBeTruthy();
  });

  it('rejects duplicates and invalid roles', async () => {
    mockDb.orgMember.findFirst.mockResolvedValue({ id: 'om-1' });
    mockDb.businessUnitMember.findFirst.mockResolvedValue({ id: 'bum-1' });
    const duplicate = await add();
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.code).toBe('conflict');

    mockDb.businessUnitMember.findFirst.mockResolvedValue(null);
    const badRole = await add(ownerActor, 'member-1', 'chief');
    expect(badRole.ok).toBe(false);
    if (!badRole.ok) expect(badRole.code).toBe('invalid_input');
  });

  it('removing a non-member is a not_found; removing a member works', async () => {
    const missing = await removeUnitMember({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      unitId: 'unit-1', memberUserId: 'member-1',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('not_found');

    mockDb.businessUnitMember.findFirst.mockResolvedValue({ id: 'bum-1', unitId: 'unit-1', userId: 'member-1' });
    const res = await removeUnitMember({
      userId: 'owner-1', orgId: 'org-1', actorId: 'owner-1', actorRole: 'owner',
      unitId: 'unit-1', memberUserId: 'member-1',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.businessUnitMember.delete).toHaveBeenCalledWith({ where: { id: 'bum-1' } });
  });

  it('a unit from another workspace is a not_found (no existence leak)', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(null);
    const res = await listUnitMembers({ unitId: 'unit-x', userId: 'owner-1', orgId: 'org-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── Rollup access boundary ────────────────────────────────────────

describe('computeUnitRollup access boundary', () => {
  const definition = { objectId: 'obj-1', aggregation: 'count' };

  it('a unit member gets their own unit\'s rollup (createdBy filtered to unit members)', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    mockDb.businessUnitMember.findFirst.mockResolvedValue({ id: 'bum-1' });
    mockDb.businessUnitMember.findMany.mockResolvedValue([
      { userId: 'member-1' },
      { userId: 'member-2' },
    ]);
    mockDb.customObjectRecord.findMany.mockResolvedValue([record('r1', { title: 'A' })]);

    const res = await computeUnitRollup('unit-1', 'obj-1', definition, memberActor);
    expect(res.ok).toBe(true);
    const where = mockDb.customObjectRecord.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      objectId: 'obj-1',
      orgId: 'org-1',
      createdBy: { in: ['member-1', 'member-2'] },
    });
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].take).toBe(10_001);
    if (res.ok) expect(res.rollup.count).toBe(1);
  });

  it('a member of unit A requesting unit B is forbidden', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow({ id: 'unit-2', name: 'Pod B' }));
    mockDb.businessUnitMember.findFirst.mockResolvedValue(null); // not a member of unit-2

    const res = await computeUnitRollup('unit-2', 'obj-1', definition, memberActor);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('unit');
    }
    expect(mockDb.customObjectRecord.findMany).not.toHaveBeenCalled();
  });

  it('a non-member viewer is forbidden', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    mockDb.businessUnitMember.findFirst.mockResolvedValue(null);
    const res = await computeUnitRollup('unit-1', 'obj-1', definition, viewerActor);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('an admin who is not a unit member still sees the unit rollup', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    mockDb.businessUnitMember.findFirst.mockResolvedValue(null);
    mockDb.businessUnitMember.findMany.mockResolvedValue([{ userId: 'member-1' }]);
    const res = await computeUnitRollup('unit-1', 'obj-1', definition, adminActor);
    expect(res.ok).toBe(true);
  });

  it('workspace-wide rollup: owner ok (no createdBy filter), member forbidden', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([record('r1', { title: 'A' })]);
    const owner = await computeUnitRollup(null, 'obj-1', definition, ownerActor);
    expect(owner.ok).toBe(true);
    const where = mockDb.customObjectRecord.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ objectId: 'obj-1', orgId: 'org-1' }); // no createdBy filter

    const member = await computeUnitRollup(null, 'obj-1', definition, memberActor);
    expect(member.ok).toBe(false);
    if (!member.ok) {
      expect(member.code).toBe('forbidden');
      expect(member.error).toContain('owners and admins');
    }
  });

  it('personal scope has no unit rollups (honest refusal)', async () => {
    const res = await computeUnitRollup('unit-1', 'obj-1', definition, personalActor);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('workspace capability');
    }
  });

  it('a unit from another workspace is a not_found (no existence leak)', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(null);
    const res = await computeUnitRollup('unit-x', 'obj-1', definition, memberActor);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── Rollup aggregations ────────────────────────────────────────────

describe('computeUnitRollup aggregations (owner, workspace-wide)', () => {
  it('sum/avg over a number field are exact; count always returned', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { title: 'A', openings: 10 }),
      record('r2', { title: 'B', openings: 20 }),
      record('r3', { title: 'C', openings: 30 }),
    ]);
    const res = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'sum', field: 'openings' }, ownerActor);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rollup.count).toBe(3);
      expect(res.rollup.sum).toBe(60);
      expect(res.rollup.avg).toBe(20);
    }
  });

  it('zero records → count 0 and null sum/avg (no zero-division)', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([]);
    const res = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'avg', field: 'openings' }, ownerActor);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rollup.count).toBe(0);
      expect(res.rollup.sum).toBe(null);
      expect(res.rollup.avg).toBe(null);
    }
  });

  it('breakdown over a select field counts option values; multiselect counts each selected option', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { seniority: 'senior' }),
      record('r2', { seniority: 'junior' }),
      record('r3', { seniority: 'senior' }),
    ]);
    const select = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'breakdown', field: 'seniority' }, ownerActor);
    expect(select.ok).toBe(true);
    if (select.ok) expect(select.rollup.breakdown).toEqual({ senior: 2, junior: 1 });

    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { benefits: ['health', 'pto'] }),
      record('r2', { benefits: ['pto'] }),
      record('r3', { benefits: [] }),
    ]);
    const multi = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'breakdown', field: 'benefits' }, ownerActor);
    expect(multi.ok).toBe(true);
    if (multi.ok) expect(multi.rollup.breakdown).toEqual({ pto: 2, health: 1 });
  });

  it('filters are F3-validated and applied in memory', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { title: 'Engineer', openings: 5 }),
      record('r2', { title: 'Designer', openings: 9 }),
    ]);
    const res = await computeUnitRollup(
      null,
      'obj-1',
      {
        objectId: 'obj-1',
        aggregation: 'count',
        filters: [{ field: 'title', op: 'contains', value: 'Engine' }],
      },
      ownerActor
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rollup.count).toBe(1);
      expect(res.rollup.scannedRecords).toBe(2);
    }
  });

  it('refuses honestly beyond the bounded scan cap', async () => {
    mockDb.customObjectRecord.findMany.mockResolvedValue(
      Array.from({ length: 10_001 }, (_, i) => record(`r${i}`, { title: 'x' }))
    );
    const res = await computeUnitRollup(null, 'obj-1', definition0(), ownerActor);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('too_large');
      expect(res.error).toContain('10000');
    }
  });

  it('unknown or wrong-typed fields are a validation error', async () => {
    const unknownField = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'sum', field: 'ghost' }, ownerActor);
    expect(unknownField.ok).toBe(false);
    if (!unknownField.ok) {
      expect(unknownField.code).toBe('validation');
      expect(unknownField.error).toContain('Unknown field "ghost"');
    }

    const wrongType = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'sum', field: 'title' }, ownerActor);
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expect(wrongType.error).toContain('number field');

    const breakdownWrongType = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'breakdown', field: 'openings' }, ownerActor);
    expect(breakdownWrongType.ok).toBe(false);
    if (!breakdownWrongType.ok) expect(breakdownWrongType.error).toContain('select or multiselect');

    const missingField = await computeUnitRollup(null, 'obj-1', { objectId: 'obj-1', aggregation: 'avg' }, ownerActor);
    expect(missingField.ok).toBe(false);
    if (!missingField.ok) expect(missingField.error).toContain('requires a field');

    const unknownFilterField = await computeUnitRollup(
      null, 'obj-1',
      { objectId: 'obj-1', aggregation: 'count', filters: [{ field: 'ghost', op: 'eq', value: 1 }] },
      ownerActor
    );
    expect(unknownFilterField.ok).toBe(false);
    if (!unknownFilterField.ok) expect(unknownFilterField.error).toContain('Invalid filters');
  });

  it('unknown object → not_found', async () => {
    mockDb.customObject.findFirst.mockResolvedValue(null);
    const res = await computeUnitRollup(null, 'obj-9', definition0(), ownerActor);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

function definition0() {
  return { objectId: 'obj-1', aggregation: 'count' as const };
}

// ── Saved reports ──────────────────────────────────────────────────

describe('custom object reports', () => {
  it('create is owner/admin only; the definition is validated honestly', async () => {
    const member = await createReport({
      actor: memberActor,
      name: 'Headcount',
      definition: { objectId: 'obj-1', aggregation: 'sum', field: 'openings' },
    });
    expect(member.ok).toBe(false);
    if (!member.ok) expect(member.code).toBe('forbidden');

    const badAggregation = await createReport({
      actor: ownerActor,
      name: 'Headcount',
      definition: { objectId: 'obj-1', aggregation: 'median' },
    });
    expect(badAggregation.ok).toBe(false);
    if (!badAggregation.ok) expect(badAggregation.error).toContain('aggregation must be one of');

    const res = await createReport({
      actor: adminActor,
      name: 'Headcount',
      definition: { objectId: 'obj-1', aggregation: 'sum', field: 'openings' },
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customObjectReport.create.mock.calls[0][0].data;
    expect(data.name).toBe('Headcount');
    expect(JSON.parse(data.definition)).toMatchObject({ objectId: 'obj-1', aggregation: 'sum', field: 'openings' });
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'custom_object_report_created')
    ).toBe(true);
  });

  it('a unitId that does not exist in the org is a not_found', async () => {
    mockDb.businessUnit.findFirst.mockResolvedValue(null);
    const res = await createReport({
      actor: ownerActor,
      name: 'Pod headcount',
      unitId: 'unit-404',
      definition: { objectId: 'obj-1', aggregation: 'count' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('sharing flips write the custom_object_report_shared audit action', async () => {
    const created = await createReport({
      actor: ownerActor,
      name: 'Shared headcount',
      definition: { objectId: 'obj-1', aggregation: 'count' },
      isShared: true,
    });
    expect(created.ok).toBe(true);
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'custom_object_report_shared')
    ).toBe(true);

    mockDb.customObjectReport.findFirst.mockResolvedValue({
      id: 'rep-1', name: 'Headcount', isShared: false, unitId: null, definition: '{}',
    });
    const updated = await updateReport({
      reportId: 'rep-1',
      actor: ownerActor,
      isShared: true,
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) expect(updated.sharedNow).toBe(true);
    expect(mockDb.customObjectReport.update.mock.calls[0][0].data.isShared).toBe(true);
    expect(
      mockDb.auditLog.create.mock.calls.some((c: any[]) => c[0].data.action === 'custom_object_report_shared')
    ).toBe(true);
  });

  it('list returns reports with parsed definitions', async () => {
    mockDb.customObjectReport.findMany.mockResolvedValue([
      { id: 'rep-1', name: 'Headcount', definition: JSON.stringify({ objectId: 'obj-1', aggregation: 'count' }) },
    ]);
    const res = await listReports({ actor: viewerActor });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.reports[0].definition).toEqual({ objectId: 'obj-1', aggregation: 'count' });
    }
  });

  it('a saved unit-scoped report computes for that unit\'s member (compute route flow)', async () => {
    // Saved report: unit-scoped, avg over openings.
    mockDb.businessUnit.findFirst.mockResolvedValue(unitRow());
    mockDb.businessUnitMember.findFirst.mockResolvedValue({ id: 'bum-1' });
    mockDb.businessUnitMember.findMany.mockResolvedValue([{ userId: 'member-1' }]);
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record('r1', { openings: 4 }, 'member-1'),
      record('r2', { openings: 6 }, 'member-1'),
    ]);

    const definition = JSON.parse(
      JSON.stringify({ objectId: 'obj-1', aggregation: 'avg', field: 'openings' })
    );
    const res = await computeUnitRollup('unit-1', 'obj-1', definition, memberActor);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rollup.avg).toBe(5);
      expect(res.rollup.unitMemberCount).toBe(1);
    }
  });
});
