// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Saved View Service (NEW-05)
// Covers: filter schema validation, SAFE_ALLOWED_FIELDS whitelist,
// share/ownership semantics, owner-only delete, apply → structured
// query description.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    savedView: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

import {
  createSavedView,
  listSavedViews,
  updateSavedView,
  deleteSavedView,
  applySavedView,
  validateViewFilters,
  SAFE_ALLOWED_FIELDS,
} from '@/lib/crm/saved-view-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const baseView = (overrides: Record<string, unknown> = {}) => ({
  id: 'view-1',
  userId: 'user-1',
  orgId: null,
  name: 'Hot leads',
  entityType: 'lead',
  filters: JSON.stringify([{ field: 'stage', op: 'eq', value: 'contacted' }]),
  sortBy: 'createdAt',
  sortDir: 'desc',
  columns: JSON.stringify(['businessName', 'stage']),
  isShared: false,
  createdBy: 'user-1',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.savedView.findFirst.mockResolvedValue(null);
  mockDb.savedView.findMany.mockResolvedValue([]);
  mockDb.savedView.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseView(data)
  );
  mockDb.savedView.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseView(data)
  );
  mockDb.savedView.delete.mockResolvedValue({});
});

describe('validateViewFilters (schema)', () => {
  it('rejects a non-array filters value', () => {
    expect(validateViewFilters('lead', 'nope').ok).toBe(false);
    expect(validateViewFilters('lead', { field: 'stage' }).ok).toBe(false);
  });

  it('rejects filter objects missing field/op', () => {
    expect(validateViewFilters('lead', [{ op: 'eq', value: 'x' }]).ok).toBe(false);
    expect(validateViewFilters('lead', [{ field: 'stage', value: 'x' }]).ok).toBe(false);
  });

  it('rejects an unknown op', () => {
    const res = validateViewFilters('lead', [{ field: 'stage', op: 'regex', value: 'x' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('op must be one of');
  });

  it('"in" requires a non-empty array value', () => {
    expect(validateViewFilters('lead', [{ field: 'stage', op: 'in', value: ['a'] }]).ok).toBe(true);
    expect(validateViewFilters('lead', [{ field: 'stage', op: 'in', value: [] }]).ok).toBe(false);
    expect(validateViewFilters('lead', [{ field: 'stage', op: 'in', value: 'a' }]).ok).toBe(false);
  });

  it('"between" requires a two-element array', () => {
    expect(validateViewFilters('lead', [{ field: 'createdAt', op: 'between', value: ['a', 'b'] }]).ok).toBe(true);
    expect(validateViewFilters('lead', [{ field: 'createdAt', op: 'between', value: ['a'] }]).ok).toBe(false);
    expect(validateViewFilters('lead', [{ field: 'createdAt', op: 'between', value: 'a' }]).ok).toBe(false);
  });
});

describe('SAFE_ALLOWED_FIELDS whitelist', () => {
  it('rejects fields that are not whitelisted for the entity', () => {
    const res = validateViewFilters('lead', [{ field: 'userId', op: 'eq', value: 'x' }]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('not allowed in lead views');
  });

  it('rejects internal/unreleased columns like techStack and discoveryJobId', () => {
    for (const field of ['techStack', 'discoveryJobId', 'sourceUrl', 'googleMapsListing']) {
      expect(validateViewFilters('lead', [{ field, op: 'eq', value: 'x' }]).ok).toBe(false);
    }
  });

  it('accepts whitelisted lead fields', () => {
    for (const field of ['stage', 'businessName', 'city', 'country', 'niche', 'followUpAt']) {
      expect(validateViewFilters('lead', [{ field, op: 'eq', value: 'x' }]).ok).toBe(true);
    }
  });

  it('uses per-entity whitelists (company fields are not valid lead fields)', () => {
    expect(validateViewFilters('lead', [{ field: 'industry', op: 'eq', value: 'x' }]).ok).toBe(false);
    expect(validateViewFilters('company', [{ field: 'industry', op: 'eq', value: 'x' }]).ok).toBe(true);
    expect(SAFE_ALLOWED_FIELDS.task).toContain('priority');
  });
});

describe('createSavedView', () => {
  it('rejects an invalid entityType', async () => {
    const res = await createSavedView({ userId: 'user-1', name: 'V', entityType: 'pizza' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('entityType must be one of');
  });

  it('rejects a sortBy outside the whitelist', async () => {
    const res = await createSavedView({
      userId: 'user-1',
      name: 'V',
      entityType: 'lead',
      sortBy: 'techStack',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('sortBy');
  });

  it('rejects an invalid sortDir', async () => {
    const res = await createSavedView({
      userId: 'user-1',
      name: 'V',
      entityType: 'lead',
      sortDir: 'up',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('sortDir');
  });

  it('rejects unknown column keys', async () => {
    const res = await createSavedView({
      userId: 'user-1',
      name: 'V',
      entityType: 'lead',
      columns: ['businessName', 'secretColumn'],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('not a known lead column');
  });

  it('rejects an empty name', async () => {
    const res = await createSavedView({ userId: 'user-1', name: '  ', entityType: 'lead' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('name is required');
  });

  it('rejects a duplicate view name per entity (conflict)', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(baseView({ id: 'other' }));
    const res = await createSavedView({ userId: 'user-1', name: 'Hot leads', entityType: 'lead' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.savedView.create).not.toHaveBeenCalled();
  });

  it('stores filters/columns as JSON strings with defaults', async () => {
    const res = await createSavedView({
      userId: 'user-1',
      orgId: 'org-1',
      name: 'My view',
      entityType: 'lead',
      filters: [{ field: 'stage', op: 'eq', value: 'contacted' }],
      columns: ['businessName'],
    });
    expect(res.ok).toBe(true);
    const data = mockDb.savedView.create.mock.calls[0][0].data;
    expect(data.filters).toBe(JSON.stringify([{ field: 'stage', op: 'eq', value: 'contacted' }]));
    expect(data.columns).toBe(JSON.stringify(['businessName']));
    expect(data.sortBy).toBe('createdAt');
    expect(data.sortDir).toBe('desc');
    expect(data.isShared).toBe(false);
  });
});

describe('listSavedViews (share/ownership)', () => {
  it('returns own views plus views shared into the same org', async () => {
    await listSavedViews({ userId: 'user-1', orgId: 'org-1', entityType: 'lead' });
    const where = mockDb.savedView.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ userId: 'user-1' }, { isShared: true, orgId: 'org-1' }]);
    expect(where.entityType).toBe('lead');
  });

  it('without an org scope only own views are returned', async () => {
    await listSavedViews({ userId: 'user-1', orgId: null });
    const where = mockDb.savedView.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ userId: 'user-1' }]);
  });
});

describe('updateSavedView (owner only)', () => {
  it('not_found when the view is owned by another user', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(null);
    const res = await updateSavedView({ viewId: 'view-1', userId: 'user-2', name: 'X' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('not_found');
      expect(res.error).toContain('only its owner');
    }
  });

  it('re-validates filters on update', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(baseView());
    const res = await updateSavedView({
      viewId: 'view-1',
      userId: 'user-1',
      filters: [{ field: 'techStack', op: 'eq', value: 'x' }],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('updates shareable flag and name for the owner', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(baseView());
    const res = await updateSavedView({
      viewId: 'view-1',
      userId: 'user-1',
      name: 'Renamed',
      isShared: true,
    });
    expect(res.ok).toBe(true);
    const args = mockDb.savedView.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: 'view-1' });
    expect(args.data.name).toBe('Renamed');
    expect(args.data.isShared).toBe(true);
  });
});

describe('deleteSavedView (owner only)', () => {
  it('deletes the view for its owner', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(baseView());
    const res = await deleteSavedView('view-1', 'user-1');
    expect(res.ok).toBe(true);
    const where = mockDb.savedView.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'view-1', userId: 'user-1' });
    expect(mockDb.savedView.delete).toHaveBeenCalledWith({ where: { id: 'view-1' } });
  });

  it('not_found for a non-owner (even if the view exists and is shared)', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(null);
    const res = await deleteSavedView('view-1', 'user-2');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('not_found');
      expect(res.error).toContain('only its owner');
    }
    expect(mockDb.savedView.delete).not.toHaveBeenCalled();
  });
});

describe('applySavedView (structured query description)', () => {
  it('returns a structured description — never SQL', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(baseView());
    const res = await applySavedView('view-1', 'user-1');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.query).toEqual({
        entityType: 'lead',
        filters: [{ field: 'stage', op: 'eq', value: 'contacted' }],
        sortBy: 'createdAt',
        sortDir: 'desc',
        columns: ['businessName', 'stage'],
      });
      const serialized = JSON.stringify(res.query);
      expect(serialized.toLowerCase()).not.toContain('select');
      expect(serialized.toLowerCase()).not.toContain('where');
    }
    const where = mockDb.savedView.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'view-1', userId: 'user-1' });
  });

  it('not_found when the view is not owned by the user', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(null);
    const res = await applySavedView('view-1', 'user-2');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects a stored view whose filters drifted outside the whitelist (defense in depth)', async () => {
    mockDb.savedView.findFirst.mockResolvedValueOnce(
      baseView({ filters: JSON.stringify([{ field: 'techStack', op: 'eq', value: 'x' }]) })
    );
    const res = await applySavedView('view-1', 'user-1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('invalid filter');
    }
  });
});
