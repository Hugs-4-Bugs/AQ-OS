// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Custom Object Relationships (NEW-11 #254)
// Covers: the DDL role matrix (owner/admin manage, member/viewer are
// refused honestly), apiName reserved words + per-object uniqueness,
// self-link rejection, the v1 relatedObjectType gate (core-model links
// are a pending product-owner decision), the record-write rule for
// link values (members attach only on records they created), cross-
// tenant record ids resolving to not_found, one-to-many uniqueness
// (conflict naming the existing record), idempotent attach, detach +
// audit, and the onDelete policies on object archive / record delete,
// plus the 1-hop traversal cap surfaced by listRelatedRecords.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    customObject: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    customObjectField: { findMany: vi.fn() },
    customObjectRecord: { findFirst: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    customObjectLink: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    customObjectLinkValue: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      delete: vi.fn(),
      deleteMany: vi.fn(),
    },
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));

import {
  createLink,
  updateLink,
  deleteLink,
  listLinks,
  attachLinkValue,
  detachLinkValue,
  listRelatedRecords,
  enforceLinkPolicyOnObjectArchive,
  enforceLinkPolicyOnRecordDelete,
} from '@/lib/custom-objects/relationship-service';
import {
  resolveWorkspaceActor,
  type WorkspaceActor,
} from '@/lib/custom-objects/custom-object-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');

const parentObject = {
  id: 'obj-1',
  userId: 'owner-1',
  orgId: 'org-1',
  apiName: 'job_postings',
  label: 'Job Posting',
  labelPlural: 'Job Postings',
  description: null,
  primaryField: 'title',
  isActive: true,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
};

const relatedObject = {
  id: 'obj-2',
  userId: 'owner-1',
  orgId: 'org-1',
  apiName: 'candidates',
  label: 'Candidate',
  labelPlural: 'Candidates',
  description: null,
  primaryField: 'name',
  isActive: true,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
};

const link = (overrides: Record<string, unknown> = {}) => ({
  id: 'link-1',
  objectId: 'obj-1',
  relatedObjectType: 'custom_object',
  relatedObjectId: 'obj-2',
  apiName: 'applications',
  label: 'Applications',
  cardinality: 'one_to_many',
  onDeletePolicy: 'detach',
  description: null,
  createdBy: 'owner-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const linkValue = (overrides: Record<string, unknown> = {}) => ({
  id: 'lv-1',
  linkId: 'link-1',
  recordId: 'rec-1',
  relatedRecordId: 'rec-2',
  userId: 'member-1',
  orgId: 'org-1',
  createdBy: 'member-1',
  createdAt: now,
  ...overrides,
});

const parentRecord = (overrides: Record<string, unknown> = {}) => ({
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

const relatedRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'rec-2',
  objectId: 'obj-2',
  userId: 'member-2',
  orgId: 'org-1',
  dataValues: JSON.stringify({ name: 'Ada Lovelace' }),
  createdBy: 'member-2',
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

/** First audit write (writeAudit passes { data: { action, ... } }). */
function auditCall(): any {
  return mockDb.auditLog.create.mock.calls[0][0].data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.customObject.findFirst.mockImplementation(async ({ where }: any) => {
    if (where.id === 'obj-1') return { ...parentObject };
    if (where.id === 'obj-2') return { ...relatedObject };
    return null; // cross-tenant / unknown objects never resolve
  });
  mockDb.customObject.findMany.mockResolvedValue([]);
  mockDb.customObject.update.mockImplementation(async ({ where, data }: any) => ({
    ...parentObject,
    id: where.id,
    ...data,
  }));
  mockDb.customObjectLink.findFirst.mockResolvedValue(null);
  mockDb.customObjectLink.findMany.mockResolvedValue([]);
  mockDb.customObjectLink.create.mockImplementation(async ({ data }: any) => ({
    ...link(),
    ...data,
  }));
  mockDb.customObjectLink.update.mockImplementation(async ({ data }: any) => ({
    ...link(),
    ...data,
  }));
  mockDb.customObjectLink.delete.mockResolvedValue({});
  mockDb.customObjectLinkValue.findFirst.mockResolvedValue(null);
  mockDb.customObjectLinkValue.findMany.mockResolvedValue([]);
  mockDb.customObjectLinkValue.count.mockResolvedValue(0);
  mockDb.customObjectLinkValue.create.mockImplementation(async ({ data }: any) => ({
    ...linkValue(),
    ...data,
  }));
  mockDb.customObjectLinkValue.delete.mockResolvedValue({});
  mockDb.customObjectLinkValue.deleteMany.mockResolvedValue({ count: 0 });
  // Tenant-scoped record lookups: rec-1 belongs to obj-1, rec-2 to obj-2,
  // anything else (foreign ids) never resolves.
  mockDb.customObjectRecord.findFirst.mockImplementation(async ({ where }: any) => {
    if (where.objectId === 'obj-1' && where.id === 'rec-1' && where.orgId === 'org-1') {
      return parentRecord();
    }
    if (where.objectId === 'obj-2' && where.id === 'rec-2' && where.orgId === 'org-1') {
      return relatedRecord();
    }
    return null;
  });
  mockDb.customObjectRecord.findMany.mockResolvedValue([]);
  mockDb.customObjectRecord.count.mockResolvedValue(0);
  mockDb.auditLog.create.mockResolvedValue({});
});

// ── createLink: DDL role matrix ─────────────────────────────────────

describe('createLink DDL role matrix', () => {
  const input = () => ({
    objectId: 'obj-1',
    apiName: 'applications',
    label: 'Applications',
    relatedObjectId: 'obj-2',
    cardinality: 'one_to_many',
  });

  it('owner can create a link (and is audited)', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, input());
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectLink.create).toHaveBeenCalledOnce();
    expect(auditCall().action).toBe('custom_object_link_created');
  });

  it('admin can create a link', async () => {
    const actor = await actorAs('admin-1', 'admin');
    const res = await createLink(actor, input());
    expect(res.ok).toBe(true);
  });

  it('member is forbidden with the honest owners-and-admins message', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await createLink(actor, input());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('owners and admins');
    }
    expect(mockDb.customObjectLink.create).not.toHaveBeenCalled();
  });

  it('viewer is forbidden', async () => {
    const actor = await actorAs('viewer-1', 'viewer');
    const res = await createLink(actor, input());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });
});

// ── createLink: validation rules ────────────────────────────────────

describe('createLink validation', () => {
  const ownerInput = (overrides: Record<string, unknown> = {}) => ({
    objectId: 'obj-1',
    apiName: 'applications',
    label: 'Applications',
    relatedObjectId: 'obj-2',
    cardinality: 'one_to_many',
    ...overrides,
  });

  it('rejects a reserved apiName', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ apiName: 'lead' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('reserved');
    }
  });

  it('rejects an apiName that does not match the pattern', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ apiName: 'Bad-Name' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('rejects a duplicate apiName on the same object with conflict', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('applications');
    }
  });

  it('rejects a self-link (objectId === relatedObjectId)', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ relatedObjectId: 'obj-1' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('itself');
    }
  });

  it("rejects relatedObjectType 'lead' as a pending product-owner decision naming the type", async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ relatedObjectType: 'lead' }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('pending product-owner decision');
      expect(res.error).toContain('lead');
    }
    expect(mockDb.customObjectLink.create).not.toHaveBeenCalled();
  });

  it('rejects an invalid cardinality / onDeletePolicy', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const badCardinality = await createLink(actor, ownerInput({ cardinality: 'one_to_one' }));
    expect(badCardinality.ok).toBe(false);
    const badPolicy = await createLink(
      actor,
      ownerInput({ onDeletePolicy: 'obliterate' })
    );
    expect(badPolicy.ok).toBe(false);
  });

  it('rejects when either object is out of scope (never leaks existence)', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ relatedObjectId: 'obj-foreign' }));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('accepts the explicit v1 relatedObjectType custom_object', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await createLink(actor, ownerInput({ relatedObjectType: 'custom_object' }));
    expect(res.ok).toBe(true);
  });
});

// ── updateLink ──────────────────────────────────────────────────────

describe('updateLink', () => {
  it('updates label/description/onDeletePolicy', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    const actor = await actorAs('admin-1', 'admin');
    const res = await updateLink(actor, {
      linkId: 'link-1',
      label: 'Apps',
      onDeletePolicy: 'block',
      description: 'Primary applications',
    });
    expect(res.ok).toBe(true);
    const args = mockDb.customObjectLink.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: 'link-1' });
    expect(args.data).toEqual({
      label: 'Apps',
      onDeletePolicy: 'block',
      description: 'Primary applications',
    });
    expect(auditCall().action).toBe('custom_object_link_updated');
  });

  it('apiName/cardinality/relatedObjectId are immutable while link values exist', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    mockDb.customObjectLinkValue.findFirst.mockResolvedValue(linkValue());
    const actor = await actorAs('owner-1', 'owner');
    const res = await updateLink(actor, { linkId: 'link-1', apiName: 'apps_v2' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('immutable');
    }
    expect(mockDb.customObjectLink.update).not.toHaveBeenCalled();
  });

  it('without values, cardinality may still be corrected (uniqueness rechecked)', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    mockDb.customObjectLinkValue.findFirst.mockResolvedValue(null);
    const actor = await actorAs('owner-1', 'owner');
    const res = await updateLink(actor, { linkId: 'link-1', cardinality: 'many_to_many' });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectLink.update.mock.calls[0][0].data.cardinality).toBe('many_to_many');
  });

  it('member cannot update a link', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    const actor = await actorAs('member-1', 'member');
    const res = await updateLink(actor, { linkId: 'link-1', label: 'Nope' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });
});

// ── deleteLink ──────────────────────────────────────────────────────

describe('deleteLink', () => {
  it('deletes the link plus all its values and audits the detached count', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    mockDb.customObjectLinkValue.count.mockResolvedValue(5);
    const actor = await actorAs('owner-1', 'owner');
    const res = await deleteLink(actor, { linkId: 'link-1' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.detachedValueCount).toBe(5);
    expect(mockDb.customObjectLinkValue.deleteMany).toHaveBeenCalledOnce();
    expect(mockDb.customObjectLink.delete).toHaveBeenCalledWith({ where: { id: 'link-1' } });
    const audit = auditCall();
    expect(audit.action).toBe('custom_object_link_deleted');
    expect(JSON.parse(audit.details).deletedValueCount).toBe(5);
  });

  it('member cannot delete a link', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    const actor = await actorAs('member-1', 'member');
    const res = await deleteLink(actor, { linkId: 'link-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.customObjectLink.delete).not.toHaveBeenCalled();
  });
});

// ── listLinks (read both directions) ────────────────────────────────

describe('listLinks', () => {
  it('returns links where the object is parent OR related, with direction', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link(),
      link({
        id: 'link-2',
        objectId: 'obj-3',
        relatedObjectId: 'obj-1',
        apiName: 'referrals',
      }),
    ]);
    mockDb.customObject.findMany.mockResolvedValue([{ id: 'obj-3' }]);
    const actor = await actorAs('viewer-1', 'viewer');
    const res = await listLinks(actor, 'obj-1');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.links).toHaveLength(2);
      expect(res.links.map((l) => l.direction)).toEqual(['parent', 'related']);
    }
  });

  it('never shows an incoming link whose parent object is out of scope', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({
        id: 'link-2',
        objectId: 'obj-foreign',
        relatedObjectId: 'obj-1',
        apiName: 'referrals',
      }),
    ]);
    mockDb.customObject.findMany.mockResolvedValue([]); // obj-foreign not in this workspace
    const actor = await actorAs('member-1', 'member');
    const res = await listLinks(actor, 'obj-1');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.links).toHaveLength(0);
  });

  it('unknown object id is not_found', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await listLinks(actor, 'obj-unknown');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── attachLinkValue ─────────────────────────────────────────────────

describe('attachLinkValue', () => {
  beforeEach(() => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
  });

  it('member can attach a value on their own record (audited)', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.alreadyAttached).toBe(false);
    const data = mockDb.customObjectLinkValue.create.mock.calls[0][0].data;
    expect(data.linkId).toBe('link-1');
    expect(data.recordId).toBe('rec-1');
    expect(data.relatedRecordId).toBe('rec-2');
    expect(data.orgId).toBe('org-1');
    expect(auditCall().action).toBe('custom_object_link_value_attached');
  });

  it("member cannot attach on another member's record (F1 rule)", async () => {
    const actor = await actorAs('member-2', 'member'); // rec-1 was created by member-1
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('records they created');
    }
    expect(mockDb.customObjectLinkValue.create).not.toHaveBeenCalled();
  });

  it('admin can attach on any record', async () => {
    const actor = await actorAs('admin-1', 'admin');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(true);
  });

  it('viewer is read-only', async () => {
    const actor = await actorAs('viewer-1', 'viewer');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('forbidden');
      expect(res.error).toContain('read-only');
    }
  });

  it('a cross-tenant related record id resolves to not_found (never leaked)', async () => {
    const actor = await actorAs('admin-1', 'admin');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-foreign',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.customObjectLinkValue.create).not.toHaveBeenCalled();
  });

  it('unknown link id is not_found', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(null);
    const actor = await actorAs('owner-1', 'owner');
    const res = await attachLinkValue(actor, {
      linkId: 'link-x',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('one_to_many: an already-attached related record conflicts, naming the existing record', async () => {
    mockDb.customObjectLinkValue.findFirst
      .mockResolvedValueOnce(null) // idempotency check: not the same value
      .mockResolvedValueOnce(linkValue({ id: 'lv-0', recordId: 'rec-9' })); // 1:N clash
    const actor = await actorAs('admin-1', 'admin');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('rec-9');
      expect(res.error).toContain('one-to-many');
    }
    expect(mockDb.customObjectLinkValue.create).not.toHaveBeenCalled();
  });

  it('many_to_many allows a related record to be attached to several records', async () => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(
      link({ cardinality: 'many_to_many' })
    );
    const actor = await actorAs('admin-1', 'admin');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(true);
    // no one-to-many uniqueness check is performed for M:N
    expect(mockDb.customObjectLinkValue.findFirst).toHaveBeenCalledTimes(1);
  });

  it('attaching the exact same value again is idempotent (alreadyAttached)', async () => {
    mockDb.customObjectLinkValue.findFirst.mockResolvedValue(linkValue());
    const actor = await actorAs('member-1', 'member');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.alreadyAttached).toBe(true);
    expect(mockDb.customObjectLinkValue.create).not.toHaveBeenCalled();
  });

  it('attaching to an archived object is refused honestly', async () => {
    mockDb.customObject.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.id === 'obj-1') return { ...parentObject, isActive: false };
      if (where.id === 'obj-2') return { ...relatedObject };
      return null;
    });
    const actor = await actorAs('admin-1', 'admin');
    const res = await attachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('archived');
    }
  });
});

// ── detachLinkValue ─────────────────────────────────────────────────

describe('detachLinkValue', () => {
  beforeEach(() => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
  });

  it('detaches the value and writes the audit event', async () => {
    mockDb.customObjectLinkValue.findFirst.mockResolvedValue(linkValue());
    const actor = await actorAs('member-1', 'member');
    const res = await detachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.customObjectLinkValue.delete).toHaveBeenCalledWith({ where: { id: 'lv-1' } });
    const audit = auditCall();
    expect(audit.action).toBe('custom_object_link_value_detached');
    expect(audit.resourceId).toBe('lv-1');
  });

  it("member cannot detach on another member's record", async () => {
    mockDb.customObjectLinkValue.findFirst.mockResolvedValue(linkValue());
    const actor = await actorAs('member-2', 'member');
    const res = await detachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.customObjectLinkValue.delete).not.toHaveBeenCalled();
  });

  it('a missing value row is not_found', async () => {
    const actor = await actorAs('member-1', 'member');
    const res = await detachLinkValue(actor, {
      linkId: 'link-1',
      recordId: 'rec-1',
      relatedRecordId: 'rec-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── listRelatedRecords (1-hop traversal) ────────────────────────────

describe('listRelatedRecords', () => {
  beforeEach(() => {
    mockDb.customObjectLink.findFirst.mockResolvedValue(link());
    mockDb.customObjectLinkValue.count.mockResolvedValue(1);
    mockDb.customObjectLinkValue.findMany.mockResolvedValue([linkValue()]);
    mockDb.customObjectRecord.findMany.mockResolvedValue([relatedRecord()]);
  });

  it('returns direct (1-hop) related records with parsed dataValues and the traversal note', async () => {
    const actor = await actorAs('viewer-1', 'viewer'); // read allowed for every role
    const res = await listRelatedRecords(actor, { linkId: 'link-1', recordId: 'rec-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.records).toHaveLength(1);
      expect(res.records[0].id).toBe('rec-2');
      expect(res.records[0].dataValues).toEqual({ name: 'Ada Lovelace' });
      expect(res.records[0].linkValueId).toBe('lv-1');
      expect(res.total).toBe(1);
      expect(res.traversal.maxDepth).toBe(1);
      expect(res.traversal.note).toBe(
        'v1 returns direct links only; multi-hop traversal is not implemented'
      );
    }
  });

  it('also resolves the reverse direction (record as the related side)', async () => {
    mockDb.customObjectLinkValue.findMany.mockResolvedValue([
      linkValue({ recordId: 'rec-9', relatedRecordId: 'rec-1' }),
    ]);
    mockDb.customObjectRecord.findMany.mockResolvedValue([parentRecord({ id: 'rec-9' })]);
    const actor = await actorAs('member-1', 'member');
    const res = await listRelatedRecords(actor, { linkId: 'link-1', recordId: 'rec-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.records.map((r) => r.id)).toEqual(['rec-9']);
    }
  });

  it('unknown record is not_found', async () => {
    const actor = await actorAs('owner-1', 'owner');
    const res = await listRelatedRecords(actor, { linkId: 'link-1', recordId: 'rec-x' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── onDelete policies: object archive ───────────────────────────────

describe('enforceLinkPolicyOnObjectArchive', () => {
  const scope = { userId: 'owner-1', orgId: 'org-1' };

  it('block policy refuses the archive, naming the count and first child record ids', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'block' }),
    ]);
    mockDb.customObjectLinkValue.count.mockResolvedValue(3);
    mockDb.customObjectLinkValue.findMany.mockResolvedValue([
      linkValue({ id: 'lv-1', relatedRecordId: 'rec-2' }),
      linkValue({ id: 'lv-2', relatedRecordId: 'rec-3' }),
    ]);
    const res = await enforceLinkPolicyOnObjectArchive('obj-1', {
      scope,
      actorId: 'owner-1',
      force: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('3');
      expect(res.error).toContain('rec-2');
      expect(res.error).toContain('rec-3');
      expect(res.error).toContain('applications');
    }
    expect(mockDb.customObjectLinkValue.deleteMany).not.toHaveBeenCalled();
  });

  it('detach policy deletes the values and audits ONE event with the count', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'detach' }),
    ]);
    mockDb.customObjectLinkValue.count.mockResolvedValue(4);
    mockDb.customObjectLinkValue.deleteMany.mockResolvedValue({ count: 4 });
    const res = await enforceLinkPolicyOnObjectArchive('obj-1', {
      scope,
      actorId: 'owner-1',
      force: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.detachedValueCount).toBe(4);
    expect(mockDb.customObjectLinkValue.deleteMany).toHaveBeenCalledOnce();
    expect(mockDb.auditLog.create).toHaveBeenCalledOnce();
    const audit = auditCall();
    expect(audit.action).toBe('custom_object_link_value_detached');
    expect(JSON.parse(audit.details).count).toBe(4);
  });

  it('cascade_archive archives the RELATED object, keeps the values and audits custom_object_archived', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'cascade_archive' }),
    ]);
    mockDb.customObjectLinkValue.count.mockResolvedValue(2);
    const res = await enforceLinkPolicyOnObjectArchive('obj-1', {
      scope,
      actorId: 'owner-1',
      force: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.archivedObjectIds).toEqual(['obj-2']);
    expect(mockDb.customObject.update).toHaveBeenCalledWith({
      where: { id: 'obj-2' },
      data: { isActive: false },
    });
    expect(mockDb.customObjectLinkValue.deleteMany).not.toHaveBeenCalled(); // values are KEPT
    const audit = auditCall();
    expect(audit.action).toBe('custom_object_archived');
    expect(audit.resourceId).toBe('obj-2');
  });

  it('without force, a link holding values is refused with an honest preview', async () => {
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'detach' }),
    ]);
    mockDb.customObjectLinkValue.count.mockResolvedValue(2);
    const res = await enforceLinkPolicyOnObjectArchive('obj-1', {
      scope,
      actorId: 'owner-1',
      force: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('force=true');
    }
    expect(mockDb.customObjectLinkValue.deleteMany).not.toHaveBeenCalled();
  });

  it('no links at all → nothing to do', async () => {
    const res = await enforceLinkPolicyOnObjectArchive('obj-1', {
      scope,
      actorId: 'owner-1',
      force: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.detachedValueCount).toBe(0);
      expect(res.archivedObjectIds).toEqual([]);
    }
  });
});

// ── onDelete policies: record delete ────────────────────────────────

describe('enforceLinkPolicyOnRecordDelete', () => {
  const scope = { userId: 'owner-1', orgId: 'org-1' };

  it('block policy refuses while values attach to the record, naming the link apiNames', async () => {
    mockDb.customObjectLinkValue.findMany.mockResolvedValue([linkValue()]);
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'block' }),
    ]);
    const res = await enforceLinkPolicyOnRecordDelete('rec-1', scope, 'owner-1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('applications');
    }
    expect(mockDb.customObjectLinkValue.deleteMany).not.toHaveBeenCalled();
  });

  it('non-blocking policies detach the participating values and audit once with the count', async () => {
    mockDb.customObjectLinkValue.findMany.mockResolvedValue([
      linkValue(),
      linkValue({ id: 'lv-2', recordId: 'rec-9', relatedRecordId: 'rec-1' }),
    ]);
    mockDb.customObjectLink.findMany.mockResolvedValue([
      link({ onDeletePolicy: 'detach' }),
    ]);
    mockDb.customObjectLinkValue.deleteMany.mockResolvedValue({ count: 2 });
    const res = await enforceLinkPolicyOnRecordDelete('rec-1', scope, 'owner-1');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.detachedValueCount).toBe(2);
    const where = mockDb.customObjectLinkValue.deleteMany.mock.calls[0][0].where;
    expect(where.orgId).toBe('org-1');
    expect(where.OR).toEqual([{ recordId: 'rec-1' }, { relatedRecordId: 'rec-1' }]);
    const audit = auditCall();
    expect(audit.action).toBe('custom_object_link_value_detached');
    expect(JSON.parse(audit.details).count).toBe(2);
  });

  it('a record with no link values deletes cleanly (no audit noise)', async () => {
    const res = await enforceLinkPolicyOnRecordDelete('rec-1', scope, 'owner-1');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.detachedValueCount).toBe(0);
    expect(mockDb.auditLog.create).not.toHaveBeenCalled();
  });
});
