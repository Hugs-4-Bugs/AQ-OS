// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM Custom Stages Service (NEW-05)
// Covers: stage CRUD, org-scoped access, delete-blocked-when-
// referenced, assign with tenant/org matching, activity entry.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    pipelineCustomStage: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    lead: {
      findFirst: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    leadActivity: {
      create: vi.fn(),
    },
  },
}));

import {
  listCustomStages,
  createCustomStage,
  updateCustomStage,
  deleteCustomStage,
  setLeadCustomStage,
  CUSTOM_STAGE_MAX_ORDER,
} from '@/lib/crm/custom-stages-service';
import { db } from '@/lib/db';

const mockDb = db as any;

const baseStage = (overrides: Record<string, unknown> = {}) => ({
  id: 'stage-1',
  orgId: 'org-1',
  name: 'Qualified',
  order: 10,
  color: '#22c55e',
  createdAt: new Date('2026-01-01'),
  updatedAt: new Date('2026-01-01'),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.pipelineCustomStage.findMany.mockResolvedValue([]);
  mockDb.pipelineCustomStage.findFirst.mockResolvedValue(null);
  mockDb.pipelineCustomStage.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseStage(data)
  );
  mockDb.pipelineCustomStage.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => baseStage(data)
  );
  mockDb.pipelineCustomStage.delete.mockResolvedValue({});
  mockDb.lead.findFirst.mockResolvedValue({ id: 'lead-1', orgId: 'org-1' });
  mockDb.lead.count.mockResolvedValue(0);
  mockDb.lead.update.mockResolvedValue({});
  mockDb.leadActivity.create.mockResolvedValue({});
});

describe('listCustomStages', () => {
  it('requires an orgId (stages are workspace-scoped)', async () => {
    const res = await listCustomStages('');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('orgId is required');
  });

  it('lists stages ordered by order', async () => {
    mockDb.pipelineCustomStage.findMany.mockResolvedValueOnce([baseStage()]);
    const res = await listCustomStages('org-1');
    expect(res.ok).toBe(true);
    const args = mockDb.pipelineCustomStage.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ orgId: 'org-1' });
    expect(args.orderBy).toEqual({ order: 'asc' });
    if (res.ok) expect(res.stages).toHaveLength(1);
  });
});

describe('createCustomStage', () => {
  it('creates a stage with validated fields', async () => {
    const res = await createCustomStage({
      orgId: 'org-1',
      name: ' Qualified ',
      order: 5,
      color: '#10b981',
    });
    expect(res.ok).toBe(true);
    const data = mockDb.pipelineCustomStage.create.mock.calls[0][0].data;
    expect(data.orgId).toBe('org-1');
    expect(data.name).toBe('Qualified');
    expect(data.order).toBe(5);
    expect(data.color).toBe('#10b981');
  });

  it('rejects an empty name', async () => {
    const res = await createCustomStage({ orgId: 'org-1', name: '   ', order: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('name is required');
  });

  it('rejects a non-integer or out-of-bounds order', async () => {
    const res1 = await createCustomStage({ orgId: 'org-1', name: 'X', order: 1.5 });
    expect(res1.ok).toBe(false);
    const res2 = await createCustomStage({
      orgId: 'org-1',
      name: 'X',
      order: CUSTOM_STAGE_MAX_ORDER + 1,
    });
    expect(res2.ok).toBe(false);
    const res3 = await createCustomStage({ orgId: 'org-1', name: 'X', order: -1 });
    expect(res3.ok).toBe(false);
  });

  it('rejects an invalid color', async () => {
    const res = await createCustomStage({ orgId: 'org-1', name: 'X', order: 1, color: 'red' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('hex');
  });

  it('rejects a duplicate stage name within the org', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage());
    const res = await createCustomStage({ orgId: 'org-1', name: 'Qualified', order: 2 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.pipelineCustomStage.create).not.toHaveBeenCalled();
  });

  it('rejects stages without an orgId', async () => {
    const res = await createCustomStage({ orgId: '', name: 'X', order: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('orgId is required');
  });
});

describe('updateCustomStage', () => {
  it('scopes the lookup to the org (other orgs → not_found)', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(null);
    const res = await updateCustomStage({ stageId: 'stage-1', orgId: 'org-2', name: 'X' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    const where = mockDb.pipelineCustomStage.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({ id: 'stage-1', orgId: 'org-2' });
  });

  it('updates fields for the right org and blocks duplicate renames', async () => {
    mockDb.pipelineCustomStage.findFirst.mockImplementation(
      async ({ where }: { where: { id?: string; name?: string } }) => {
        if (where.id === 'stage-1') return baseStage();
        if (where.name === 'Other Stage') return baseStage({ id: 'stage-2' });
        return null;
      }
    );
    const ok = await updateCustomStage({
      stageId: 'stage-1',
      orgId: 'org-1',
      name: 'Renamed',
      order: 12,
    });
    expect(ok.ok).toBe(true);
    expect(mockDb.pipelineCustomStage.update).toHaveBeenCalledWith({
      where: { id: 'stage-1' },
      data: { name: 'Renamed', order: 12 },
    });

    const conflict = await updateCustomStage({
      stageId: 'stage-1',
      orgId: 'org-1',
      name: 'Other Stage',
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe('conflict');
  });
});

describe('deleteCustomStage', () => {
  it('blocks deletion while leads still reference the stage', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage());
    mockDb.lead.count.mockResolvedValueOnce(4);
    const res = await deleteCustomStage('stage-1', 'org-1');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('conflict');
      expect(res.error).toContain('4 lead(s)');
    }
    expect(mockDb.pipelineCustomStage.delete).not.toHaveBeenCalled();
    expect(mockDb.lead.count).toHaveBeenCalledWith({ where: { customStageId: 'stage-1' } });
  });

  it('deletes when no lead references it', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage());
    mockDb.lead.count.mockResolvedValueOnce(0);
    const res = await deleteCustomStage('stage-1', 'org-1');
    expect(res.ok).toBe(true);
    expect(mockDb.pipelineCustomStage.delete).toHaveBeenCalledWith({
      where: { id: 'stage-1' },
    });
  });

  it('not_found when the stage belongs to another org', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(null);
    const res = await deleteCustomStage('stage-1', 'org-2');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

describe('setLeadCustomStage', () => {
  it('assigns the stage and records an activity timeline entry', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage());
    const res = await setLeadCustomStage({
      leadId: 'lead-1',
      customStageId: 'stage-1',
      userId: 'user-1',
    });
    expect(res.ok).toBe(true);
    // Tenant guard on the lead.
    const leadWhere = mockDb.lead.findFirst.mock.calls[0][0].where;
    expect(leadWhere).toEqual({ id: 'lead-1', userId: 'user-1' });
    expect(mockDb.lead.update).toHaveBeenCalledWith({
      where: { id: 'lead-1' },
      data: { customStageId: 'stage-1' },
    });
    const activity = mockDb.leadActivity.create.mock.calls[0][0].data;
    expect(activity.leadId).toBe('lead-1');
    expect(activity.type).toBe('custom_stage_set');
    expect(activity.description).toContain('Qualified');
  });

  it('tenant guard: lead not owned by the user → not_found', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await setLeadCustomStage({
      leadId: 'lead-9',
      customStageId: 'stage-1',
      userId: 'user-2',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.lead.update).not.toHaveBeenCalled();
  });

  it('rejects a stage that does not exist', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(null);
    const res = await setLeadCustomStage({
      leadId: 'lead-1',
      customStageId: 'ghost',
      userId: 'user-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });

  it('rejects a stage whose org does not match the lead org', async () => {
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage({ orgId: 'org-B' }));
    const res = await setLeadCustomStage({
      leadId: 'lead-1', // org-1
      customStageId: 'stage-1',
      userId: 'user-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('different workspace');
    }
    expect(mockDb.lead.update).not.toHaveBeenCalled();
  });

  it('rejects an orgless lead (stages are org-scoped)', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ id: 'lead-1', orgId: null });
    mockDb.pipelineCustomStage.findFirst.mockResolvedValueOnce(baseStage());
    const res = await setLeadCustomStage({
      leadId: 'lead-1',
      customStageId: 'stage-1',
      userId: 'user-1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('different workspace');
  });
});
