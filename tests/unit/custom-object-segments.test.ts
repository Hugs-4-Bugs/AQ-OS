// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Custom Object Segments (NEW-11 #255)
// Covers: personal segment creation by members, the isShared gate
// (members refused honestly, owners/admins allowed), F3 filter
// validation against the object's real field definitions (unknown
// field, disallowed op), name uniqueness conflicts, the visibility
// rule (shared + own personal only; another member's personal segment
// never resolves), preview returning a COUNT ONLY (exact response
// keys), the bounded-scan cap refusing with too_large instead of a
// wrong count, and the update/delete permission matrix.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    customObject: { findFirst: vi.fn(), findMany: vi.fn() },
    customObjectField: { findMany: vi.fn() },
    customObjectRecord: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    customObjectSegment: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import {
  createSegment,
  updateSegment,
  deleteSegment,
  getSegment,
  listSegments,
  previewSegmentCount,
} from '@/lib/custom-objects/segment-service';
import {
  resolveWorkspaceActor,
  type WorkspaceActor,
} from '@/lib/custom-objects/custom-object-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');

const object = {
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
};

const fieldDefs = [
  { id: 'f1', objectId: 'obj-1', apiName: 'title', label: 'Title', fieldType: 'text', options: '[]', isRequired: true, validation: '{}', createdAt: now },
  { id: 'f2', objectId: 'obj-1', apiName: 'openings', label: 'Openings', fieldType: 'number', options: '[]', isRequired: false, validation: '{}', createdAt: now },
  { id: 'f3', objectId: 'obj-1', apiName: 'remote', label: 'Remote', fieldType: 'boolean', options: '[]', isRequired: false, validation: '{}', createdAt: now },
  { id: 'f4', objectId: 'obj-1', apiName: 'seniority', label: 'Seniority', fieldType: 'select', options: '["junior","mid","senior"]', isRequired: false, validation: '{}', createdAt: now },
];

const segment = (overrides: Record<string, unknown> = {}) => ({
  id: 'seg-1',
  objectId: 'obj-1',
  name: 'High openings',
  filters: JSON.stringify([{ field: 'openings', op: 'gt', value: 2 }]),
  isShared: false,
  createdBy: 'member-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const record = (overrides: Record<string, unknown> = {}) => ({
  id: 'rec-1',
  objectId: 'obj-1',
  userId: 'member-1',
  orgId: 'org-1',
  dataValues: JSON.stringify({ title: 'Backend Engineer', openings: 3 }),
  createdBy: 'member-1',
  updatedBy: null,
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

/** Resolve a workspace actor with a given role (role resolution is real). */
async function actorAs(userId: string, role: string): Promise<WorkspaceActor> {
  mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
  mockDb.orgMember.findFirst.mockResolvedValue({ role });
  const res = await resolveWorkspaceActor({ id: userId, orgId: 'org-1' });
  if (!res.ok) throw new Error(res.error);
  return res;
}

/** Make a segment row resolvable by id (uniqueness lookups find nothing). */
function segmentResolves(fix: Record<string, unknown>) {
  mockDb.customObjectSegment.findFirst.mockImplementation(async ({ where }: any) => {
    if (where && where.id === fix.id) return { ...fix };
    return null;
  });
}

/** First audit write (writeAudit passes { data: { action, ... } }). */
function auditCall(): any {
  return mockDb.auditLog.create.mock.calls[0][0].data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customObject.findFirst.mockImplementation(async ({ where }: any) => {
    if (where.id === 'obj-1') return { ...object };
    return null; // cross-tenant / unknown objects never resolve
  });
  mockDb.customObjectField.findMany.mockResolvedValue(fieldDefs);
  mockDb.customObjectSegment.findFirst.mockResolvedValue(null);
  mockDb.customObjectSegment.findMany.mockResolvedValue([]);
  mockDb.customObjectSegment.create.mockImplementation(async ({ data }: any) => ({
    ...segment(),
    ...data,
  }));
  mockDb.customObjectSegment.update.mockImplementation(async ({ data }: any) => ({
    ...segment(),
    ...data,
  }));
  mockDb.customObjectSegment.delete.mockResolvedValue({});
  mockDb.customObjectRecord.findFirst.mockResolvedValue(null);
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.customObjectRecord.count.mockResolvedValue(0);
  mockDb.auditLog.create.mockResolvedValue({});
});

// ── createSegment ───────────────────────────────────────────────────

describe('createSegment', () => {
  it('member can create a PERSONAL segment (filters validated, audited)', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, {
      objectId: 'obj-1',
      name: 'My shortlist',
      filters: [{ field: 'openings', op: 'gt', value: 2 }],
    });
    expect(res.ok).toBe(true);
    const data = mockDb.customObjectSegment.create.mock.calls[0][0].data;
    expect(data.isShared).toBe(false);
    expect(data.createdBy).toBe('member-1');
    expect(JSON.parse(data.filters)).toEqual([{ field: 'openings', op: 'gt', value: 2 }]);
    expect(auditCall().action).toBe('custom_object_segment_created');
  });

  it('member attempting isShared=true is forbidden with the honest message', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, {
      objectId: 'obj-1',
      name: 'Team shortlist',
      isShared: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('owners and admins');
    }
    expect(mockDb.customObjectSegment.create).not.toHaveBeenCalled();
  });

  it('admin can create a shared segment', async () => {
    const actor = await actorAs('admin-1', 'admin');
    const res = await createSegment(actor, {
      objectId: 'obj-1',
      name: 'Team shortlist',
      isShared: true,
      filters: [{ field: 'remote', op: 'eq', value: true }],
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectSegment.create.mock.calls[0][0].data.isShared).toBe(true);
  });

  it('viewer is read-only (cannot create segments)', async () => {
    const actor = await actorAs('viewer-1', 'viewer');
    const res = await createSegment(actor, { objectId: 'obj-1', name: 'Nope' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('rejects blank and over-long names', async () => {
    const actor = await actorAs('member-1', 'member');
    expect((await createSegment(actor, { objectId: 'obj-1', name: '   ' })).ok).toBe(false);
    const long = (await createSegment(actor, { objectId: 'obj-1', name: 'x'.repeat(81) })).ok;
    expect(long).toBe(false);
    expect((await createSegment(actor, { objectId: 'obj-1', name: 'x'.repeat(80) })).ok).toBe(true);
  });

  it('unknown filter field → validation error naming the field', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, {
      objectId: 'obj-1',
      name: 'Broken',
      filters: [{ field: 'ghost', op: 'eq', value: 1 }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Unknown filter field "ghost"');
    }
    expect(mockDb.customObjectSegment.create).not.toHaveBeenCalled();
  });

  it('disallowed op for the field type → validation error naming the op', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, {
      objectId: 'obj-1',
      name: 'Broken op',
      filters: [{ field: 'remote', op: 'gt', value: true }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('"gt"');
    }
  });

  it('duplicate name for the same creator is a conflict', async () => {
    mockDb.customObjectSegment.findFirst.mockResolvedValue(segment());
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, { objectId: 'obj-1', name: 'High openings' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('High openings');
    }
  });

  it('unknown object id is not_found', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createSegment(actor, { objectId: 'obj-x', name: 'Any' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── updateSegment / deleteSegment permission matrix ────────────────

describe('updateSegment', () => {
  it('member updates their own personal segment (filters revalidated)', async () => {
    segmentResolves(segment());
    const actor = await actorAs('member-1', 'member');
    const ok = await updateSegment(actor, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      name: 'Renamed',
      filters: [{ field: 'openings', op: 'gte', value: 5 }],
    });
    expect(ok.ok).toBe(true);
    expect(mockDb.customObjectSegment.update.mock.calls[0][0].data.name).toBe('Renamed');

    const bad = await updateSegment(actor, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      filters: [{ field: 'ghost', op: 'eq', value: 1 }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('validation');
  });

  it('member cannot update a shared segment owned by someone else', async () => {
    segmentResolves(segment({ createdBy: 'member-2', isShared: true }));
    const actor = await actorAs('member-1', 'member');
    const res = await updateSegment(actor, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      name: 'Hijacked',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.customObjectSegment.update).not.toHaveBeenCalled();
  });

  it("a member never sees another member's personal segment (not_found)", async () => {
    segmentResolves(segment({ createdBy: 'member-2' }));
    const actor = await actorAs('member-1', 'member');
    const res = await updateSegment(actor, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      name: 'Hijacked',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('member cannot share even their own segment; admin can share a personal one', async () => {
    segmentResolves(segment());
    const member = await actorAs('member-1', 'member');
    const denied = await updateSegment(member, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      isShared: true,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe('forbidden');

    const admin = await actorAs('admin-1', 'admin');
    const allowed = await updateSegment(admin, {
      objectId: 'obj-1',
      segmentId: 'seg-1',
      isShared: true,
    });
    expect(allowed.ok).toBe(true);
    expect(mockDb.customObjectSegment.update.mock.calls[0][0].data.isShared).toBe(true);
    expect(auditCall().action).toBe('custom_object_segment_updated');
  });
});

describe('deleteSegment', () => {
  it('member can delete their own personal segment (audited)', async () => {
    segmentResolves(segment());
    const actor = await actorAs('member-1', 'member');
    const res = await deleteSegment(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectSegment.delete).toHaveBeenCalledWith({ where: { id: 'seg-1' } });
    expect(auditCall().action).toBe('custom_object_segment_deleted');
  });

  it('delete by a non-owner member (someone else’s shared segment) is forbidden', async () => {
    segmentResolves(segment({ createdBy: 'member-2', isShared: true }));
    const actor = await actorAs('member-1', 'member');
    const res = await deleteSegment(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.customObjectSegment.delete).not.toHaveBeenCalled();
  });

  it('a member never sees another member’s personal segment (not_found)', async () => {
    segmentResolves(segment({ createdBy: 'member-2' }));
    const actor = await actorAs('member-1', 'member');
    const res = await deleteSegment(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── listSegments (visibility) ────────────────────────────────────────

describe('listSegments', () => {
  it('queries shared segments + the caller’s own personal ones', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await listSegments(actor, 'obj-1');
    expect(res.ok).toBe(true);
    const where = mockDb.customObjectSegment.findMany.mock.calls[0][0].where;
    expect(where.objectId).toBe('obj-1');
    expect(where.OR).toEqual([{ isShared: true }, { createdBy: 'member-1' }]);
  });

  it('returns segments with parsed filters', async () => {
    mockDb.customObjectSegment.findMany.mockResolvedValue([segment()]);
    const actor = await actorAs('member-1', 'member');
    const res = await listSegments(actor, 'obj-1');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.segments[0].filters).toEqual([{ field: 'openings', op: 'gt', value: 2 }]);
      expect(typeof res.segments[0].filters).toBe('object'); // never a raw JSON string
    }
  });

  it('getSegment resolves a shared segment for any member', async () => {
    segmentResolves(segment({ isShared: true, createdBy: 'admin-1' }));
    const actor = await actorAs('member-1', 'member');
    const res = await getSegment(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(true);
  });
});

// ── previewSegmentCount (COUNT ONLY) ────────────────────────────────

describe('previewSegmentCount', () => {
  it('returns ONLY count, filterDefinition and computedAt (count computed by the F3 predicate)', async () => {
    segmentResolves(segment());
    mockDb.customObjectRecord.findMany.mockResolvedValue([
      record({ id: 'r1', dataValues: JSON.stringify({ openings: 3 }) }),
      record({ id: 'r2', dataValues: JSON.stringify({ openings: 5 }) }),
      record({ id: 'r3', dataValues: JSON.stringify({ openings: 1 }) }),
    ]);
    const actor = await actorAs('member-1', 'member');
    const res = await previewSegmentCount(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(Object.keys(res).sort()).toEqual(['computedAt', 'count', 'filterDefinition', 'ok']);
      expect(res.count).toBe(2); // 3 and 5 match openings > 2; 1 does not
      expect(res.filterDefinition).toEqual([{ field: 'openings', op: 'gt', value: 2 }]);
      expect(typeof res.computedAt).toBe('string');
    }
  });

  it('without filters the count is a plain scoped DB count', async () => {
    segmentResolves(
      segment({ filters: '[]', name: 'Everyone', isShared: true, createdBy: 'admin-1' })
    );
    mockDb.customObjectRecord.count.mockResolvedValue(42);
    const actor = await actorAs('viewer-1', 'viewer'); // preview is a read
    const res = await previewSegmentCount(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.count).toBe(42);
    const where = mockDb.customObjectRecord.count.mock.calls[0][0].where;
    expect(where.objectId).toBe('obj-1');
    expect(where.orgId).toBe('org-1');
  });

  it('refuses honestly with too_large when the scan cap is exceeded (never a wrong count)', async () => {
    segmentResolves(segment());
    const rows = Array.from({ length: 10_001 }, (_, i) =>
      record({ id: `r${i}`, dataValues: JSON.stringify({ openings: i }) })
    );
    mockDb.customObjectRecord.findMany.mockResolvedValue(rows);
    const actor = await actorAs('member-1', 'member');
    const res = await previewSegmentCount(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('too_large');
      expect(res.error).toContain('10000');
    }
    // The bounded scan mirrors listRecords: take = MAX_FILTER_SCAN + 1.
    expect(mockDb.customObjectRecord.findMany.mock.calls[0][0].take).toBe(10_001);
  });

  it('a member cannot preview another member’s personal segment (not_found)', async () => {
    segmentResolves(segment({ createdBy: 'member-2' }));
    const actor = await actorAs('member-1', 'member');
    const res = await previewSegmentCount(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('a stored definition invalidated by a removed field is refused, not guessed', async () => {
    segmentResolves(segment());
    mockDb.customObjectField.findMany.mockResolvedValue(
      fieldDefs.filter((f) => f.apiName !== 'openings')
    );
    const actor = await actorAs('member-1', 'member');
    const res = await previewSegmentCount(actor, { objectId: 'obj-1', segmentId: 'seg-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('openings');
    }
  });
});
