// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Bulk Operations Service (NEW-05)
// Covers: batch bounds, per-lead tenant guards, whitelisted fields
// only, partial-failure reporting, tag modes, bulk delete.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
    },
    customFieldDefinition: {
      findFirst: vi.fn(),
    },
    customFieldValue: {
      upsert: vi.fn(),
    },
  },
}));

import {
  bulkUpdateLeads,
  bulkTagLeads,
  bulkDeleteLeads,
  assertBatchBounds,
  BULK_MAX_BATCH,
} from '@/lib/crm/bulk-operations-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const lead = (id: string, tags = '[]') => ({
  id,
  userId: 'user-1',
  tags,
  select: { id: true, tags: true },
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
    where.id === 'lead-missing' ? null : lead(where.id)
  );
  mockDb.lead.update.mockResolvedValue({});
  mockDb.lead.delete.mockResolvedValue({});
  mockDb.user.findFirst.mockResolvedValue({ id: 'user-2' });
  mockDb.customFieldDefinition.findFirst.mockResolvedValue({
    id: 'def-1',
    userId: 'user-1',
    orgId: null,
    entityType: 'lead',
    apiName: 'priority',
    fieldType: 'text',
    options: '[]',
    isActive: true,
  });
  mockDb.customFieldValue.upsert.mockResolvedValue({ id: 'val-1', value: 'high' });
});

describe('assertBatchBounds', () => {
  it('rejects non-arrays and empty arrays', () => {
    expect(assertBatchBounds('x').ok).toBe(false);
    expect(assertBatchBounds([]).ok).toBe(false);
  });

  it('rejects batches above the hard bound', () => {
    const ids = Array.from({ length: BULK_MAX_BATCH + 1 }, (_, i) => `lead-${i}`);
    const res = assertBatchBounds(ids);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(String(BULK_MAX_BATCH));
  });

  it('rejects non-string ids', () => {
    expect(assertBatchBounds(['a', 42]).ok).toBe(false);
    expect(assertBatchBounds(['a', '  ']).ok).toBe(false);
  });
});

describe('bulkUpdateLeads', () => {
  it('rejects payloads with non-whitelisted fields (stage is NOT bulk-editable)', async () => {
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      payload: { stage: 'contacted' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('stage');
    expect(mockDb.lead.update).not.toHaveBeenCalled();
  });

  it('rejects a batch above the bound before any DB access', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `lead-${i}`);
    const res = await bulkUpdateLeads({ userId: 'user-1', ids, payload: { tags: ['a'] } });
    expect(res.ok).toBe(false);
    expect(mockDb.lead.findFirst).not.toHaveBeenCalled();
  });

  it('updates tags (stored as JSON) for owned leads', async () => {
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1', 'lead-2'],
      payload: { tags: ['vip', 'warm'] },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.succeeded).toEqual(['lead-1', 'lead-2']);
      expect(res.failed).toEqual([]);
    }
    for (const id of ['lead-1', 'lead-2']) {
      expect(mockDb.lead.update).toHaveBeenCalledWith({
        where: { id },
        data: { tags: JSON.stringify(['vip', 'warm']) },
      });
    }
  });

  it('parses followUpAt into a Date and reassigns the owner only to an existing user', async () => {
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      payload: { followUpAt: '2026-03-01T10:00:00Z', ownerUserId: 'user-2' },
    });
    expect(res.ok).toBe(true);
    const data = mockDb.lead.update.mock.calls[0][0].data;
    expect(data.followUpAt instanceof Date).toBe(true);
    expect(data.userId).toBe('user-2');
    expect(mockDb.user.findFirst).toHaveBeenCalledWith({
      where: { id: 'user-2' },
      select: { id: true },
    });
  });

  it('rejects owner reassignment to a non-existent user before any write', async () => {
    mockDb.user.findFirst.mockResolvedValueOnce(null);
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      payload: { ownerUserId: 'ghost' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('does not reference an existing user');
    expect(mockDb.lead.update).not.toHaveBeenCalled();
  });

  it('per-lead tenant guard: foreign leads fail honestly, the rest succeed', async () => {
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1', 'lead-missing', 'lead-2'],
      payload: { tags: ['a'] },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.requested).toBe(3);
      expect(res.succeeded).toEqual(['lead-1', 'lead-2']);
      expect(res.failed).toEqual([{ id: 'lead-missing', reason: 'Lead not found in your workspace.' }]);
    }
    // The missing lead is never written.
    const writtenIds = mockDb.lead.update.mock.calls.map((c: any[]) => c[0].where.id);
    expect(writtenIds).toEqual(['lead-1', 'lead-2']);
  });

  it('reports custom field validation failures per lead without updating direct fields', async () => {
    // Definition found, but the value fails validation for the second field.
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      payload: { tags: ['a'], customFields: { priority: 12345 } },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.succeeded).toEqual([]);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0].reason).toContain('priority');
    }
    // tags must NOT be written when the custom field pre-validation failed
    expect(mockDb.lead.update).not.toHaveBeenCalled();
  });

  it('sets valid custom fields via the typed value store', async () => {
    const res = await bulkUpdateLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      payload: { customFields: { priority: 'high' } },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.succeeded).toEqual(['lead-1']);
    expect(mockDb.customFieldValue.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { definitionId_entityId: { definitionId: 'def-1', entityId: 'lead-1' } },
      })
    );
  });
});

describe('bulkTagLeads', () => {
  it('replace mode overwrites existing tags', async () => {
    mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      lead(where.id, JSON.stringify(['old']))
    );
    const res = await bulkTagLeads({
      userId: 'user-1',
      ids: ['lead-1'],
      tags: ['new'],
      mode: 'replace',
    });
    expect(res.ok).toBe(true);
    expect(mockDb.lead.update.mock.calls[0][0].data.tags).toBe(JSON.stringify(['new']));
  });

  it('add mode merges without duplicates; remove mode removes', async () => {
    mockDb.lead.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      lead(where.id, JSON.stringify(['a', 'b']))
    );
    await bulkTagLeads({ userId: 'user-1', ids: ['lead-1'], tags: ['b', 'c'], mode: 'add' });
    expect(mockDb.lead.update.mock.calls[0][0].data.tags).toBe(JSON.stringify(['a', 'b', 'c']));

    await bulkTagLeads({ userId: 'user-1', ids: ['lead-1'], tags: ['a'], mode: 'remove' });
    expect(mockDb.lead.update.mock.calls[1][0].data.tags).toBe(JSON.stringify(['b']));
  });

  it('rejects an invalid mode and malformed tags', async () => {
    const badMode = await bulkTagLeads({ userId: 'user-1', ids: ['lead-1'], tags: ['a'], mode: 'up' });
    expect(badMode.ok).toBe(false);

    const badTags = await bulkTagLeads({ userId: 'user-1', ids: ['lead-1'], tags: 'not-json', mode: 'add' });
    expect(badTags.ok).toBe(false);
  });

  it('per-lead tenant guard with honest partial failure', async () => {
    const res = await bulkTagLeads({
      userId: 'user-1',
      ids: ['lead-1', 'lead-missing'],
      tags: ['a'],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.succeeded).toEqual(['lead-1']);
      expect(res.failed).toEqual([{ id: 'lead-missing', reason: 'Lead not found in your workspace.' }]);
    }
  });
});

describe('bulkDeleteLeads', () => {
  it('deletes only owned leads and reports the rest as failed', async () => {
    const res = await bulkDeleteLeads({ userId: 'user-1', ids: ['lead-1', 'lead-missing'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.succeeded).toEqual(['lead-1']);
      expect(res.failed).toEqual([{ id: 'lead-missing', reason: 'Lead not found in your workspace.' }]);
    }
    expect(mockDb.lead.delete).toHaveBeenCalledTimes(1);
    expect(mockDb.lead.delete).toHaveBeenCalledWith({ where: { id: 'lead-1' } });
  });

  it('surfaces per-lead delete errors in the failure report', async () => {
    mockDb.lead.delete.mockRejectedValueOnce(new Error('FK constraint'));
    const res = await bulkDeleteLeads({ userId: 'user-1', ids: ['lead-1', 'lead-2'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.succeeded).toEqual(['lead-2']);
      expect(res.failed).toEqual([{ id: 'lead-1', reason: 'FK constraint' }]);
    }
  });

  it('respects the batch bound', async () => {
    const ids = Array.from({ length: BULK_MAX_BATCH + 1 }, (_, i) => `lead-${i}`);
    const res = await bulkDeleteLeads({ userId: 'user-1', ids });
    expect(res.ok).toBe(false);
    expect(mockDb.lead.delete).not.toHaveBeenCalled();
  });
});
