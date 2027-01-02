// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Dedupe & Merge Service (NEW-05)
// Covers: candidate detection (case/whitespace normalization, domain
// key), merge moving relations without overwriting, non-destructive
// duplicate handling, audit written.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    leadCompany: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    customFieldValue: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    leadActivity: {
      updateMany: vi.fn(),
    },
    task: {
      updateMany: vi.fn(),
    },
    communication: {
      updateMany: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
  },
}));

import {
  detectDuplicateLeads,
  mergeLeads,
  normalizeBusinessName,
  leadDomainKey,
} from '@/lib/crm/dedupe-merge-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const leadRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'lead-1',
  businessName: 'Acme Ltd',
  website: null,
  email: null,
  city: null,
  country: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  isActive: true,
  notes: 'original note',
  orgId: null,
  userId: 'user-1',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.lead.findMany.mockResolvedValue([]);
  mockDb.lead.findFirst.mockResolvedValue(null);
  mockDb.lead.update.mockResolvedValue({});
  mockDb.leadCompany.findMany.mockResolvedValue([]);
  mockDb.leadCompany.findFirst.mockResolvedValue(null);
  mockDb.leadCompany.update.mockResolvedValue({});
  mockDb.customFieldValue.findMany.mockResolvedValue([]);
  mockDb.customFieldValue.findFirst.mockResolvedValue(null);
  mockDb.customFieldValue.update.mockResolvedValue({});
  mockDb.leadActivity.updateMany.mockResolvedValue({ count: 0 });
  mockDb.task.updateMany.mockResolvedValue({ count: 0 });
  mockDb.communication.updateMany.mockResolvedValue({ count: 0 });
  mockDb.auditLog.create.mockResolvedValue({});
});

describe('normalization helpers', () => {
  it('normalizes business names case-insensitively with collapsed whitespace', () => {
    expect(normalizeBusinessName('  ACME    ltd ')).toBe('acme ltd');
    expect(normalizeBusinessName('Acme Ltd')).toBe(normalizeBusinessName('acme   LTD'));
    expect(normalizeBusinessName(null)).toBe('');
  });

  it('derives the domain key from website first, then email', () => {
    expect(leadDomainKey({ website: 'https://WWW.Acme.com/x', email: 'a@gmail.com' })).toBe('acme.com');
    expect(leadDomainKey({ website: null, email: 'Person@ACME.com' })).toBe('acme.com');
    expect(leadDomainKey({ website: '', email: 'nope' })).toBeNull();
    expect(leadDomainKey({})).toBeNull();
  });
});

describe('detectDuplicateLeads', () => {
  it('pairs leads with the same normalized name AND domain at score 1.0', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      leadRow({ id: 'a', businessName: 'Acme Ltd', website: 'acme.com', createdAt: new Date('2026-01-01') }),
      leadRow({ id: 'b', businessName: 'acme   LTD', email: 'x@acme.com', createdAt: new Date('2026-02-01') }),
    ]);
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].score).toBe(1.0);
    // The older lead is suggested as the primary.
    expect(candidates[0].primary.id).toBe('a');
    expect(candidates[0].duplicate.id).toBe('b');
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'user-1', isActive: true });
  });

  it('uses the email domain as the key when there is no website', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      leadRow({ id: 'a', businessName: 'Acme Ltd', email: 'a@acme.com' }),
      leadRow({ id: 'b', businessName: 'ACME Ltd', email: 'b@acme.com' }),
    ]);
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].score).toBe(1.0);
  });

  it('scores name-only matches lower when domains are unknown', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      leadRow({ id: 'a', businessName: 'Acme Ltd' }),
      leadRow({ id: 'b', businessName: 'acme ltd' }),
    ]);
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].score).toBe(0.85);
  });

  it('scores same-name/different-domain pairs at 0.6 (still a candidate)', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      leadRow({ id: 'a', businessName: 'Acme Ltd', website: 'acme.com' }),
      leadRow({ id: 'b', businessName: 'acme ltd', website: 'acme.io' }),
    ]);
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].score).toBe(0.6);
  });

  it('excludes inactive (already merged) leads from the scan', async () => {
    mockDb.lead.findMany.mockImplementationOnce(async ({ where }: { where: { isActive?: boolean } }) =>
      where.isActive === true
        ? [leadRow({ id: 'a', businessName: 'Acme Ltd' })]
        : []
    );
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    // The scan must demand active leads only…
    const args = mockDb.lead.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ userId: 'user-1', isActive: true });
    // …and with only one active lead in the group there is no pair.
    expect(candidates).toHaveLength(0);
  });

  it('does not pair leads with different names', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([
      leadRow({ id: 'a', businessName: 'Acme Ltd', website: 'acme.com' }),
      leadRow({ id: 'b', businessName: 'Other Co', website: 'acme.com' }),
    ]);
    const { candidates } = await detectDuplicateLeads({ userId: 'user-1' });
    expect(candidates).toHaveLength(0);
  });

  it('scopes the scan to an org when provided', async () => {
    mockDb.lead.findMany.mockResolvedValueOnce([]);
    await detectDuplicateLeads({ userId: 'user-1', orgId: 'org-1' });
    const where = mockDb.lead.findMany.mock.calls[0][0].where;
    expect(where.orgId).toBe('org-1');
  });
});

describe('mergeLeads — guards', () => {
  it('rejects merging a lead into itself', async () => {
    const res = await mergeLeads({ primaryId: 'x', duplicateId: 'x', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('itself');
  });

  it('not_found when the primary lead is not owned by the user', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('not_found when the duplicate lead is not owned by the user', async () => {
    mockDb.lead.findFirst
      .mockResolvedValueOnce(leadRow({ id: 'a' }))
      .mockResolvedValueOnce(null);
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects merging an already-inactive duplicate', async () => {
    mockDb.lead.findFirst
      .mockResolvedValueOnce(leadRow({ id: 'a' }))
      .mockResolvedValueOnce(leadRow({ id: 'b', isActive: false }));
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
  });
});

describe('mergeLeads — relation moves', () => {
  const setup = () => {
    mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'a' ? leadRow({ id: 'a' }) : leadRow({ id: 'b' })
    );
  };

  it('moves leadCompany associations but never overwrites the primary\'s', async () => {
    setup();
    mockDb.leadCompany.findMany.mockResolvedValueOnce([
      { id: 'assoc-1', companyId: 'c1' },
      { id: 'assoc-2', companyId: 'c2' },
    ]);
    // The primary already has an association with c1.
    mockDb.leadCompany.findFirst.mockImplementation(
      async ({ where }: { where: { companyId: string } }) =>
        where.companyId === 'c1' ? { id: 'primary-assoc' } : null
    );
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.moved.leadCompany).toBe(1); // only assoc-2 moved
    }
    expect(mockDb.leadCompany.update).toHaveBeenCalledTimes(1);
    expect(mockDb.leadCompany.update).toHaveBeenCalledWith({
      where: { id: 'assoc-2' },
      data: { leadId: 'a' },
    });
  });

  it('moves custom field values without overwriting existing primary values', async () => {
    setup();
    mockDb.customFieldValue.findMany.mockResolvedValueOnce([
      { id: 'v1', definitionId: 'def-1', value: 'high' },
      { id: 'v2', definitionId: 'def-2', value: 'x' },
    ]);
    mockDb.customFieldValue.findFirst.mockImplementation(
      async ({ where }: { where: { definitionId: string } }) =>
        where.definitionId === 'def-1' ? { id: 'existing' } : null
    );
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.moved.customFieldValues).toBe(1);
    expect(mockDb.customFieldValue.update).toHaveBeenCalledTimes(1);
    expect(mockDb.customFieldValue.update).toHaveBeenCalledWith({
      where: { id: 'v2' },
      data: { entityId: 'a' },
    });
  });

  it('repoints activities, tasks and communications via updateMany', async () => {
    setup();
    mockDb.leadActivity.updateMany.mockResolvedValue({ count: 5 });
    mockDb.task.updateMany.mockResolvedValue({ count: 2 });
    mockDb.communication.updateMany.mockResolvedValue({ count: 3 });
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.moved.activities).toBe(5);
      expect(res.moved.tasks).toBe(2);
      expect(res.moved.communications).toBe(3);
    }
    expect(mockDb.leadActivity.updateMany).toHaveBeenCalledWith({
      where: { leadId: 'b' },
      data: { leadId: 'a' },
    });
    expect(mockDb.task.updateMany).toHaveBeenCalledWith({
      where: { leadId: 'b' },
      data: { leadId: 'a' },
    });
    expect(mockDb.communication.updateMany).toHaveBeenCalledWith({
      where: { leadId: 'b' },
      data: { leadId: 'a' },
    });
  });
});

describe('mergeLeads — non-destructive duplicate handling & audit', () => {
  const setup = () => {
    mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === 'a' ? leadRow({ id: 'a', notes: 'keep this' }) : leadRow({ id: 'b', notes: 'dup note' })
    );
  };

  it('deactivates the duplicate (isActive=false, deletedAt) and keeps its notes with a merge marker', async () => {
    setup();
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(true);
    const updateArgs = mockDb.lead.update.mock.calls[0][0];
    expect(updateArgs.where).toEqual({ id: 'b' });
    expect(updateArgs.data.isActive).toBe(false);
    expect(updateArgs.data.deletedAt instanceof Date).toBe(true);
    // The duplicate's own notes are preserved with the merge marker appended.
    expect(updateArgs.data.notes).toContain('dup note');
    expect(updateArgs.data.notes).toContain(`[merged into a on`);
    // The duplicate row is NOT deleted.
    expect(mockDb.lead.delete).toBeUndefined();
  });

  it('writes a leads_merged audit event', async () => {
    setup();
    const res = await mergeLeads({ primaryId: 'a', duplicateId: 'b', userId: 'user-1' });
    expect(res.ok).toBe(true);
    expect(mockDb.auditLog.create).toHaveBeenCalledTimes(1);
    const args = mockDb.auditLog.create.mock.calls[0][0].data;
    expect(args.userId).toBe('user-1');
    expect(args.action).toBe('leads_merged');
    expect(args.resource).toBe('lead');
    expect(args.resourceId).toBe('a');
    const details = JSON.parse(args.details);
    expect(details.primaryId).toBe('a');
    expect(details.duplicateId).toBe('b');
  });
});
