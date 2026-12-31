// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: CRM History Service + honest deal-pipeline
// (NEW-05, issue #236)
// Covers:
//   • recordStageHistory (best-effort writer, source sanitization)
//   • the moveLeadToStage hook writing the LeadStageHistory row
//   • getLeadStageHistory (ordering, merge with LeadActivity coverage,
//     coverageNote honesty, tenant isolation)
//   • getLeadActivityHistory (legacy timeline, malformed metadata)
//   • getPipelineHistoryReport (per-stage aggregation, dwell-time
//     averages, transition matrix, by-owner grouping, honest
//     by-campaign unavailability, dedupe of twin writes, bounds)
//   • /api/dashboard/deal-pipeline: REAL computed timeToClose /
//     avgDealTrend or honest nulls — no hardcoded values remain.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

// ── Shared db mock (fully mocked — no real database) ────────────────

const state = vi.hoisted(() => ({
  user: { id: 'user-1', orgId: 'org-1' } as { id: string; orgId: string | null },
  leadFindFirst: vi.fn(),
  leadFindMany: vi.fn(),
  leadUpdate: vi.fn(),
  leadStageHistoryCreate: vi.fn(),
  leadStageHistoryFindMany: vi.fn(),
  leadActivityCreate: vi.fn(),
  leadActivityFindMany: vi.fn(),
  userFindUnique: vi.fn(),
  dealFindMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: state.leadFindFirst,
      findMany: state.leadFindMany,
      update: state.leadUpdate,
    },
    leadStageHistory: {
      create: state.leadStageHistoryCreate,
      findMany: state.leadStageHistoryFindMany,
    },
    leadActivity: {
      create: state.leadActivityCreate,
      findMany: state.leadActivityFindMany,
    },
    user: {
      findUnique: state.userFindUnique,
    },
    deal: {
      findMany: state.dealFindMany,
    },
  },
}));

vi.mock('@/lib/lead-audit', () => ({ logAuditEvent: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/lead-score-recalc', () => ({ recalcLeadScores: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/workspace-context', () => ({
  getActiveWorkspaceIdForUser: vi.fn(async () => null),
}));
vi.mock('@/lib/webhooks/event-emitters', () => ({
  emitLeadStageChanged: vi.fn(async () => {}),
}));
vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: unknown, handler: (user: unknown) => Promise<unknown>) =>
    handler(state.user)),
}));

import {
  recordStageHistory,
  getLeadStageHistory,
  getLeadActivityHistory,
  getPipelineHistoryReport,
  LEAD_HISTORY_MAX_ROWS,
  PIPELINE_REPORT_MAX_LEADS,
  PIPELINE_REPORT_MAX_HISTORY_ROWS,
  PIPELINE_REPORT_MAX_ACTIVITY_ROWS,
} from '@/lib/crm/crm-history-service';
import { moveLeadToStage } from '@/lib/pipeline-service';
import { GET as getDealPipeline } from '@/app/api/dashboard/deal-pipeline/route';
import { GET as getLeadHistoryRoute } from '@/app/api/crm/history/lead/[leadId]/route';
import { GET as getPipelineHistoryRoute } from '@/app/api/crm/history/pipeline/route';
import { db } from '@/lib/db';

const mockDb = db as any;

const historyRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'h-1',
  leadId: 'lead-1',
  orgId: 'org-1',
  fromStage: 'discovered',
  toStage: 'contacted',
  changedBy: 'user-1',
  source: 'manual',
  changedAt: daysAgo(10),
  ...overrides,
});

const stageChangeActivity = (overrides: Record<string, unknown> = {}) => ({
  id: 'act-1',
  leadId: 'lead-1',
  type: 'stage_change',
  description: 'Stage changed from "discovered" to "contacted"',
  metadata: JSON.stringify({ fromStage: 'discovered', toStage: 'contacted', changedBy: 'user-1' }),
  createdAt: daysAgo(20),
  ...overrides,
});

const seedLead = {
  id: 'lead-1',
  userId: 'user-1',
  orgId: 'org-1',
  stage: 'contacted',
  isActive: true,
  businessName: 'Test Business',
  createdAt: daysAgo(40),
};

beforeEach(() => {
  vi.clearAllMocks();
  state.user = { id: 'user-1', orgId: 'org-1' };
  state.leadFindFirst.mockResolvedValue({ id: 'lead-1' });
  state.leadFindMany.mockResolvedValue([]);
  state.leadUpdate.mockResolvedValue({});
  state.leadStageHistoryCreate.mockResolvedValue(historyRow());
  state.leadStageHistoryFindMany.mockResolvedValue([]);
  state.leadActivityFindMany.mockResolvedValue([]);
  state.userFindUnique.mockResolvedValue({ name: 'Alice', email: 'alice@example.test' });
  state.dealFindMany.mockResolvedValue([]);
});

// ── recordStageHistory ──────────────────────────────────────────────

describe('recordStageHistory', () => {
  it('writes the transition row with the given fields', async () => {
    await recordStageHistory({
      leadId: 'lead-1',
      orgId: 'org-1',
      fromStage: 'discovered',
      toStage: 'contacted',
      changedBy: 'user-1',
      source: 'workflow',
    });
    expect(mockDb.leadStageHistory.create).toHaveBeenCalledWith({
      data: {
        leadId: 'lead-1',
        orgId: 'org-1',
        fromStage: 'discovered',
        toStage: 'contacted',
        changedBy: 'user-1',
        source: 'workflow',
      },
    });
  });

  it('sanitizes an unknown source to manual and accepts the vocabulary', async () => {
    await recordStageHistory({
      leadId: 'lead-1',
      orgId: null,
      fromStage: null,
      toStage: 'discovered',
      changedBy: 'user-1',
      source: 'not-a-source',
    });
    expect(mockDb.leadStageHistory.create.mock.calls[0][0].data.source).toBe('manual');
    await recordStageHistory({
      leadId: 'lead-1',
      fromStage: 'replied',
      toStage: 'interested',
      changedBy: 'user-1',
      source: 'reply',
    });
    expect(mockDb.leadStageHistory.create.mock.calls[1][0].data.source).toBe('reply');
  });

  it('is best-effort: a database failure never throws', async () => {
    mockDb.leadStageHistory.create.mockRejectedValueOnce(new Error('table missing'));
    await expect(
      recordStageHistory({
        leadId: 'lead-1',
        fromStage: 'discovered',
        toStage: 'contacted',
        changedBy: 'user-1',
      })
    ).resolves.toBeUndefined();
  });

  it('skips the write when required fields are missing', async () => {
    await recordStageHistory({ leadId: '', fromStage: 'a', toStage: 'b', changedBy: 'u' });
    await recordStageHistory({ leadId: 'lead-1', fromStage: 'a', toStage: '', changedBy: 'u' });
    await recordStageHistory({ leadId: 'lead-1', fromStage: 'a', toStage: 'b', changedBy: '' });
    expect(mockDb.leadStageHistory.create).not.toHaveBeenCalled();
  });
});

// ── pipeline-service hook ───────────────────────────────────────────

describe('moveLeadToStage — LeadStageHistory hook (NEW-05)', () => {
  it('records the transition in LeadStageHistory on a real move', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ ...seedLead, stage: 'discovered', orgId: 'org-1' });
    const result = await moveLeadToStage('lead-1', 'contacted', 'user-1');
    expect(result.success).toBe(true);
    expect(mockDb.leadStageHistory.create).toHaveBeenCalledTimes(1);
    expect(mockDb.leadStageHistory.create).toHaveBeenCalledWith({
      data: {
        leadId: 'lead-1',
        orgId: 'org-1',
        fromStage: 'discovered',
        toStage: 'contacted',
        changedBy: 'user-1',
        source: 'manual',
      },
    });
  });

  it('persists orgId: null for a personal-scope lead', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ ...seedLead, orgId: null, stage: 'discovered' });
    await moveLeadToStage('lead-1', 'contacted', 'user-1');
    expect(mockDb.leadStageHistory.create.mock.calls[0][0].data.orgId).toBeNull();
  });

  it('writes nothing on the idempotent same-stage no-op', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ ...seedLead, stage: 'contacted' });
    const result = await moveLeadToStage('lead-1', 'contacted', 'user-1');
    expect(result.success).toBe(true);
    expect(mockDb.leadStageHistory.create).not.toHaveBeenCalled();
    expect(mockDb.leadActivity.create).not.toHaveBeenCalled();
  });

  it('never breaks the stage move when the history write fails', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce({ ...seedLead, stage: 'discovered' });
    mockDb.leadStageHistory.create.mockRejectedValueOnce(new Error('write failed'));
    const result = await moveLeadToStage('lead-1', 'contacted', 'user-1');
    expect(result.success).toBe(true);
    expect(result.toStage).toBe('contacted');
    expect(mockDb.leadStageHistory.create).toHaveBeenCalledTimes(1);
  });
});

// ── getLeadStageHistory ─────────────────────────────────────────────

describe('getLeadStageHistory', () => {
  it('returns the ordered history with sources and the honest coverageNote', async () => {
    mockDb.leadStageHistory.findMany.mockResolvedValueOnce([
      historyRow({ id: 'h-2', changedAt: daysAgo(5), fromStage: 'contacted', toStage: 'negotiation' }),
      historyRow({ id: 'h-1', changedAt: daysAgo(10) }),
    ]);
    const res = await getLeadStageHistory({ leadId: 'lead-1', actor: { userId: 'user-1', orgId: null } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.history.map((h) => h.id)).toEqual(['h-1', 'h-2']);
    expect(res.history[0].fromStage).toBe('discovered');
    expect(res.history[0].toStage).toBe('contacted');
    expect(res.history[0].origin).toBe('lead_stage_history');
    expect(res.sources).toEqual(['lead_stage_history']);
    // per-lead reads are bounded
    expect(mockDb.leadStageHistory.findMany.mock.calls[0][0].take).toBe(LEAD_HISTORY_MAX_ROWS);
    expect(mockDb.leadActivity.findMany.mock.calls[0][0].take).toBe(LEAD_HISTORY_MAX_ROWS);
    expect(res.coverageNote).toBe(
      'stage history is recorded from this version forward; earlier transitions exist as LeadActivity entries only'
    );
  });

  it('merges pre-deployment LeadActivity entries and drops the twin write of the first history row', async () => {
    // A stage move writes the LeadActivity entry and the LeadStageHistory
    // row a few ms apart — the twin must be counted exactly once.
    mockDb.leadStageHistory.findMany.mockResolvedValueOnce([
      historyRow({
        id: 'h-1',
        fromStage: 'contacted',
        toStage: 'negotiation',
        changedAt: daysAgo(10),
      }),
    ]);
    mockDb.leadActivity.findMany.mockResolvedValueOnce([
      // pre-deployment transition: kept, merged before the history rows
      stageChangeActivity({
        id: 'act-old',
        createdAt: daysAgo(20),
        metadata: JSON.stringify({ fromStage: 'discovered', toStage: 'contacted' }),
      }),
      // twin of the history row above: dropped via the dedupe window
      stageChangeActivity({
        id: 'act-twin',
        createdAt: new Date(daysAgo(10).getTime() + 5000),
        metadata: JSON.stringify({ fromStage: 'contacted', toStage: 'negotiation' }),
      }),
    ]);
    const res = await getLeadStageHistory({ leadId: 'lead-1', actor: { userId: 'user-1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.history.map((h) => h.id)).toEqual(['act-old', 'h-1']);
    expect(res.history[0].origin).toBe('lead_activity');
    expect(res.history[0].source).toBe('unknown');
    expect(res.history[1].origin).toBe('lead_stage_history');
    expect(res.sources).toEqual(['lead_stage_history', 'lead_activity']);
  });

  it('uses LeadActivity alone when no history rows exist yet (pre-deployment lead)', async () => {
    mockDb.leadStageHistory.findMany.mockResolvedValueOnce([]);
    mockDb.leadActivity.findMany.mockResolvedValueOnce([
      stageChangeActivity({ id: 'a-1', createdAt: daysAgo(30) }),
      stageChangeActivity({
        id: 'a-2',
        createdAt: daysAgo(15),
        metadata: JSON.stringify({ fromStage: 'contacted', toStage: 'negotiation', changedBy: 'user-1' }),
      }),
    ]);
    const res = await getLeadStageHistory({ leadId: 'lead-1', actor: { userId: 'user-1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.history.map((h) => h.id)).toEqual(['a-1', 'a-2']);
    expect(res.sources).toEqual(['lead_activity']);
  });

  it('tenant isolation: a lead outside the actor scope is not_found', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await getLeadStageHistory({ leadId: 'lead-9', actor: { userId: 'user-1' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
    expect(mockDb.leadStageHistory.findMany).not.toHaveBeenCalled();
  });

  it('scopes the lead lookup by owner or same org (workspace sharing)', async () => {
    await getLeadStageHistory({ leadId: 'lead-1', actor: { userId: 'user-1', orgId: 'org-1' } });
    expect(mockDb.lead.findFirst.mock.calls[0][0].where).toEqual({
      id: 'lead-1',
      OR: [{ userId: 'user-1' }, { orgId: 'org-1' }],
    });
    await getLeadStageHistory({ leadId: 'lead-1', actor: { userId: 'user-1', orgId: null } });
    expect(mockDb.lead.findFirst.mock.calls[1][0].where).toEqual({ id: 'lead-1', userId: 'user-1' });
  });
});

// ── getLeadActivityHistory ──────────────────────────────────────────

describe('getLeadActivityHistory', () => {
  it('parses stage_change entries in order and skips malformed metadata', async () => {
    const oldEntryAt = daysAgo(20);
    mockDb.leadActivity.findMany.mockResolvedValueOnce([
      stageChangeActivity({ id: 'a-1', createdAt: oldEntryAt }),
      stageChangeActivity({ id: 'a-2', createdAt: daysAgo(10) }),
      stageChangeActivity({ id: 'a-bad', metadata: 'not-json' }),
      stageChangeActivity({ id: 'a-bad2', metadata: JSON.stringify({ fromStage: 'x' }) }),
    ]);
    const res = await getLeadActivityHistory({ leadId: 'lead-1', actor: { userId: 'user-1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.entries.map((e) => e.id)).toEqual(['a-1', 'a-2']);
    expect(res.entries[0].fromStage).toBe('discovered');
    expect(res.entries[0].toStage).toBe('contacted');
    expect(res.entries[0].changedAt).toEqual(oldEntryAt);
    expect(res.sources).toEqual(['lead_activity']);
  });

  it('tenant isolation: other-scope lead → not_found', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const res = await getLeadActivityHistory({ leadId: 'ghost', actor: { userId: 'user-2' } });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('not_found');
  });
});

// ── getPipelineHistoryReport ─────────────────────────────────────────

describe('getPipelineHistoryReport', () => {
  function seedReportFixture() {
    // Three leads in the actor's workspace (lead-2 owned by a teammate).
    mockDb.lead.findMany.mockResolvedValue([
      { id: 'lead-1', userId: 'user-1', stage: 'negotiation', createdAt: daysAgo(40) },
      { id: 'lead-2', userId: 'user-2', stage: 'negotiation', createdAt: daysAgo(40) },
      { id: 'lead-3', userId: 'user-1', stage: 'contacted', createdAt: daysAgo(40) },
    ]);
    mockDb.leadStageHistory.findMany.mockResolvedValue([
      historyRow({
        id: 'r1', leadId: 'lead-1', changedAt: daysAgo(30),
        fromStage: 'discovered', toStage: 'contacted',
      }),
      historyRow({
        id: 'r2', leadId: 'lead-1', changedAt: daysAgo(10),
        fromStage: 'contacted', toStage: 'negotiation',
      }),
      historyRow({
        id: 'r3', leadId: 'lead-2', changedAt: daysAgo(25), source: 'manual',
        fromStage: 'discovered', toStage: 'contacted',
      }),
      historyRow({
        id: 'r4', leadId: 'lead-2', changedAt: daysAgo(5), source: 'reply',
        fromStage: 'contacted', toStage: 'negotiation',
      }),
      historyRow({
        id: 'r5', leadId: 'lead-3', changedAt: daysAgo(20), source: 'autopilot',
        fromStage: 'discovered', toStage: 'contacted',
      }),
    ]);
    mockDb.user.findUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        where.id === 'user-1'
          ? { name: 'Alice', email: 'alice@example.test' }
          : { name: null, email: 'bob@example.test' }
    );
  }

  it('aggregates per-stage counts and dwell-time averages honestly', async () => {
    seedReportFixture();
    const res = await getPipelineHistoryReport({ actor: { userId: 'user-1', orgId: 'org-1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const { report } = res;

    const byStage = Object.fromEntries(report.stages.map((s) => [s.stage, s]));
    // entered / exited / currentCount
    expect(byStage.contacted.entered).toBe(3);
    expect(byStage.contacted.exited).toBe(2);
    expect(byStage.contacted.currentCount).toBe(1);
    expect(byStage.discovered.entered).toBe(0);
    expect(byStage.discovered.exited).toBe(3);
    expect(byStage.discovered.currentCount).toBe(0);
    expect(byStage.negotiation.entered).toBe(2);
    expect(byStage.negotiation.exited).toBe(0);
    expect(byStage.negotiation.currentCount).toBe(2);

    // avgDaysInStage: discovered has 3 creation→first-transition samples
    // (10d, 15d, 20d) → 15; contacted has 2 samples → null (never 0).
    expect(byStage.discovered.avgDaysInStage).toBe(15);
    expect(byStage.discovered.avgDaysSampleCount).toBe(3);
    expect(byStage.contacted.avgDaysInStage).toBeNull();
    expect(byStage.contacted.avgDaysSampleCount).toBe(2);
    expect(byStage.negotiation.avgDaysInStage).toBeNull();
    expect(byStage.negotiation.avgDaysSampleCount).toBe(0);

    // transition matrix from→to
    expect(report.transitions).toEqual([
      { from: 'discovered', to: 'contacted', count: 3 },
      { from: 'contacted', to: 'negotiation', count: 2 },
    ]);

    // top sources (ties broken alphabetically)
    expect(report.sources).toEqual([
      { source: 'manual', count: 3 },
      { source: 'autopilot', count: 1 },
      { source: 'reply', count: 1 },
    ]);

    // by-team (lead owner) grouping with resolved names
    expect(report.byOwner).toEqual([
      { ownerId: 'user-1', ownerName: 'Alice', transitions: 3 },
      { ownerId: 'user-2', ownerName: 'bob@example.test', transitions: 2 },
    ]);

    // honest by-campaign unavailability
    expect(report.byCampaign).toEqual([]);
    expect(report.byCampaignNote).toBe(
      'leads do not reference campaigns in the current schema — by-campaign reporting is unavailable'
    );
    expect(report.coverageNote).toBe(
      'stage history is recorded from this version forward; earlier transitions exist as LeadActivity entries only'
    );
  });

  it('tenant-scopes the lead scan (owner OR shared org) and enforces bounds', async () => {
    seedReportFixture();
    const res = await getPipelineHistoryReport({ actor: { userId: 'user-1', orgId: 'org-1' } });
    expect(res.ok).toBe(true);
    const leadArgs = mockDb.lead.findMany.mock.calls[0][0];
    expect(leadArgs.where).toEqual({
      OR: [{ userId: 'user-1' }, { orgId: 'org-1' }],
      isActive: true,
    });
    expect(leadArgs.take).toBe(PIPELINE_REPORT_MAX_LEADS);
    expect(mockDb.leadStageHistory.findMany.mock.calls[0][0].take).toBe(PIPELINE_REPORT_MAX_HISTORY_ROWS);
    expect(mockDb.leadActivity.findMany.mock.calls[0][0].take).toBe(PIPELINE_REPORT_MAX_ACTIVITY_ROWS);

    // personal scope: plain owner filter
    await getPipelineHistoryReport({ actor: { userId: 'user-1', orgId: null } });
    expect(mockDb.lead.findMany.mock.calls[1][0].where).toEqual({
      userId: 'user-1',
      isActive: true,
    });

    // per-lead history reads are bounded too
    expect(LEAD_HISTORY_MAX_ROWS).toBe(500);
  });

  it('counts a LeadActivity transition exactly once when both sources record it', async () => {
    mockDb.lead.findMany.mockResolvedValue([
      { id: 'lead-1', userId: 'user-1', stage: 'negotiation', createdAt: daysAgo(30) },
    ]);
    mockDb.leadStageHistory.findMany.mockResolvedValue([
      historyRow({
        id: 'h-1', fromStage: 'contacted', toStage: 'negotiation', changedAt: daysAgo(10),
      }),
    ]);
    mockDb.leadActivity.findMany.mockResolvedValue([
      // pre-deployment: kept (coverage)
      stageChangeActivity({
        id: 'act-old', createdAt: daysAgo(20),
        metadata: JSON.stringify({ fromStage: 'discovered', toStage: 'contacted' }),
      }),
      // twin of the history row: dropped, not double counted
      stageChangeActivity({
        id: 'act-twin', createdAt: new Date(daysAgo(10).getTime() + 2000),
        metadata: JSON.stringify({ fromStage: 'contacted', toStage: 'negotiation' }),
      }),
    ]);
    const res = await getPipelineHistoryReport({ actor: { userId: 'user-1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const byStage = Object.fromEntries(res.report.stages.map((s) => [s.stage, s]));
    expect(byStage.contacted.entered).toBe(1);
    expect(byStage.negotiation.entered).toBe(1);
    expect(res.report.transitions).toHaveLength(2);
    expect(res.report.sources).toContainEqual({ source: 'unknown', count: 1 });
  });

  it('validates the range and returns an empty-but-honest report for no leads', async () => {
    const invalid1 = await getPipelineHistoryReport({ actor: { userId: 'user-1' }, range: { days: 0 } });
    expect(invalid1.ok).toBe(false);
    const invalid2 = await getPipelineHistoryReport({ actor: { userId: 'user-1' }, range: { days: 400 } });
    expect(invalid2.ok).toBe(false);
    const invalid3 = await getPipelineHistoryReport({ actor: { userId: 'user-1' }, range: { days: 1.5 } });
    expect(invalid3.ok).toBe(false);
    if (!invalid3.ok) expect(invalid3.code).toBe('validation');

    // no leads in scope → empty aggregation, bounds disclose the scan
    mockDb.lead.findMany.mockResolvedValue([]);
    const res = await getPipelineHistoryReport({ actor: { userId: 'user-1' }, range: { days: 7 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.report.stages).toEqual([]);
    expect(res.report.transitions).toEqual([]);
    expect(res.report.range.days).toBe(7);
    expect(res.report.bounds.leadsScanned).toBe(0);
    expect(mockDb.leadStageHistory.findMany).not.toHaveBeenCalled();
  });
});

// ── GET /api/dashboard/deal-pipeline (honesty fix, issue #236) ──────

describe('GET /api/dashboard/deal-pipeline — computed-or-null values', () => {
  function seedPipelineFixture(options: {
    leads?: Array<{ id: string; stage: string; createdAt: Date }>;
    activities?: Array<{ leadId: string; from: string; to: string; at: Date }>;
    deals?: Array<{ status: string; proposedPrice: number | null; finalPrice: number | null; createdAt: Date }>;
  } = {}) {
    const leads = options.leads ?? [];
    mockDb.lead.findMany.mockResolvedValue(leads);
    mockDb.deal.findMany.mockResolvedValue(options.deals ?? []);
    mockDb.leadActivity.findMany.mockResolvedValue(
      (options.activities ?? []).map((entry, index) => ({
        id: `act-${index}`,
        leadId: entry.leadId,
        type: 'stage_change',
        metadata: JSON.stringify({ fromStage: entry.from, toStage: entry.to, changedBy: 'user-1' }),
        createdAt: entry.at,
      }))
    );
  }

  it('computes timeToClose from ≥3 recorded transitions instead of a hardcoded number', async () => {
    seedPipelineFixture({
      leads: [1, 2, 3, 4].map((n) => ({
        id: `lead-${n}`,
        stage: 'contacted',
        createdAt: daysAgo(40),
      })),
      activities: [
        { leadId: 'lead-1', from: 'discovered', to: 'contacted', at: daysAgo(30) }, // 10d in discovered
        { leadId: 'lead-2', from: 'discovered', to: 'contacted', at: daysAgo(25) }, // 15d
        { leadId: 'lead-3', from: 'discovered', to: 'contacted', at: daysAgo(15) }, // 25d
        { leadId: 'lead-4', from: 'discovered', to: 'contacted', at: daysAgo(10) }, // 30d
      ],
    });
    const response = await getDealPipeline(new NextRequest('http://localhost/api/dashboard/deal-pipeline'));
    const body = await response.json();
    expect(response.status).toBe(200);
    // REAL average of (10, 15, 25, 30) = 20 — not the old hardcoded 5.
    expect(body.data.timeToClose.discovered).toBe(20);
    expect(body.data.timeToClose.discovered).not.toBe(5);
    // stages with no samples → null, never a fabricated number.
    expect(body.data.timeToClose.contacted).toBeNull();
    expect(body.data.timeToClose.discussion).toBeNull();
    expect(body.data.timeToClose.negotiation).toBeNull();
    expect(Object.keys(body.data.timeToClose).sort()).toEqual(
      ['contacted', 'discovered', 'discussion', 'negotiation']
    );
    expect(body.data.timeToCloseNote).toBe(
      'computed from recorded stage transitions; stages with fewer than 3 transitions are null'
    );
    expect(body.data.avgDealTrend).toBeNull();
    expect(body.data.avgDealTrendNote).toBe(
      'month-over-month change in average won-deal size; null when either month has no won deals'
    );
    // The rest of the response shape is unchanged.
    expect(body.data.stages.map((s: { key: string }) => s.key)).toEqual([
      'discovered', 'contacted', 'discussion', 'negotiation', 'won', 'lost',
    ]);
    expect(body.data).toHaveProperty('winRate');
    expect(body.data).toHaveProperty('avgDealSize');
    expect(body.data).toHaveProperty('monthlyTrend');
    expect(body.data).toHaveProperty('totalPipelineValue');
    // tenant scoping preserved
    expect(mockDb.lead.findMany.mock.calls[0][0].where).toEqual({ userId: 'user-1', isActive: true });
    expect(mockDb.leadActivity.findMany.mock.calls[0][0].where).toEqual({
      type: 'stage_change',
      lead: { userId: 'user-1', isActive: true },
    });
  });

  it('returns null for a stage with only 2 transitions (fewer than 3 data points)', async () => {
    seedPipelineFixture({
      leads: [
        { id: 'lead-1', stage: 'contacted', createdAt: daysAgo(40) },
        { id: 'lead-2', stage: 'contacted', createdAt: daysAgo(40) },
      ],
      activities: [
        { leadId: 'lead-1', from: 'discovered', to: 'contacted', at: daysAgo(30) },
        { leadId: 'lead-2', from: 'discovered', to: 'contacted', at: daysAgo(10) },
      ],
    });
    const response = await getDealPipeline(new NextRequest('http://localhost/api/dashboard/deal-pipeline'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.timeToClose.discovered).toBeNull();
    expect(body.data.timeToClose.contacted).toBeNull();
  });

  it('computes avgDealTrend from real won deals month-over-month', async () => {
    const now = new Date();
    const mid = (monthOffset: number) => new Date(now.getFullYear(), now.getMonth() + monthOffset, 15);
    seedPipelineFixture({
      leads: [{ id: 'lead-1', stage: 'closed_won', createdAt: daysAgo(60) }],
      deals: [
        // previous month: one won deal worth 100 → avg 100
        { status: 'accepted', proposedPrice: 100, finalPrice: null, createdAt: mid(-1) },
        // current month: two won deals worth 100 + 200 → avg 150 → +50%
        { status: 'won', proposedPrice: 100, finalPrice: null, createdAt: mid(0) },
        { status: 'accepted', proposedPrice: null, finalPrice: 200, createdAt: mid(0) },
        // not won — must not count
        { status: 'draft', proposedPrice: 999, finalPrice: null, createdAt: mid(0) },
      ],
    });
    const response = await getDealPipeline(new NextRequest('http://localhost/api/dashboard/deal-pipeline'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.avgDealTrend).toBe(50);
    expect(body.data.avgDealSize).toBe(133); // (100 + 100 + 200) / 3 won deals
  });

  it('returns avgDealTrend null when there are no deals (no fabricated trend)', async () => {
    seedPipelineFixture({ leads: [], activities: [], deals: [] });
    const response = await getDealPipeline(new NextRequest('http://localhost/api/dashboard/deal-pipeline'));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.avgDealTrend).toBeNull();
    expect(body.data.avgDealTrendNote).toContain('null when either month has no won deals');
    expect(body.data.avgDealSize).toBe(0);
    expect(body.data.timeToClose.discovered).toBeNull();
  });

  it('never returns the old hardcoded constants (5/8/12/7 or trend 0)', async () => {
    // Distinct fixture producing a different average than any hardcoded value.
    seedPipelineFixture({
      leads: [1, 2, 3].map((n) => ({ id: `lead-${n}`, stage: 'contacted', createdAt: daysAgo(100) })),
      activities: [
        { leadId: 'lead-1', from: 'discovered', to: 'contacted', at: daysAgo(90) }, // 10d
        { leadId: 'lead-2', from: 'discovered', to: 'contacted', at: daysAgo(80) }, // 20d
        { leadId: 'lead-3', from: 'discovered', to: 'contacted', at: daysAgo(70) }, // 30d
      ],
    });
    const response = await getDealPipeline(new NextRequest('http://localhost/api/dashboard/deal-pipeline'));
    const body = await response.json();
    expect(body.data.timeToClose.discovered).toBe(20);
    // none of the old fake constants survive anywhere in timeToClose
    expect(Object.values(body.data.timeToClose)).not.toContain(5);
    expect(Object.values(body.data.timeToClose)).not.toContain(8);
    expect(Object.values(body.data.timeToClose)).not.toContain(12);
    expect(Object.values(body.data.timeToClose)).not.toContain(7);
    // the trend is an honest null, not a fake 0
    expect(body.data.avgDealTrend).not.toBe(0);
    expect(body.data.avgDealTrend).toBeNull();
  });
});

// ── Routes: /api/crm/history/* ──────────────────────────────────────

describe('GET /api/crm/history/lead/[leadId]', () => {
  it('returns the merged history with sources and coverageNote', async () => {
    mockDb.leadStageHistory.findMany.mockResolvedValueOnce([
      historyRow({ id: 'h-1', changedAt: daysAgo(10) }),
    ]);
    const request = new NextRequest('http://localhost/api/crm/history/lead/lead-1');
    const response = await getLeadHistoryRoute(request, {
      params: Promise.resolve({ leadId: 'lead-1' }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.leadId).toBe('lead-1');
    expect(body.history).toHaveLength(1);
    expect(body.sources).toEqual(['lead_stage_history']);
    expect(body.coverageNote).toContain('from this version forward');
    expect(body.activity).toBeUndefined();
  });

  it('exposes the raw LeadActivity timeline with ?include=activity', async () => {
    // mockResolvedValue (not Once): the route reads both sources — first
    // for the merged history, then again for the raw activity timeline.
    mockDb.leadStageHistory.findMany.mockResolvedValue([historyRow()]);
    mockDb.leadActivity.findMany.mockResolvedValue([stageChangeActivity()]);
    const request = new NextRequest('http://localhost/api/crm/history/lead/lead-1?include=activity');
    const response = await getLeadHistoryRoute(request, {
      params: Promise.resolve({ leadId: 'lead-1' }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.activity.entries).toHaveLength(1);
    expect(body.activity.sources).toEqual(['lead_activity']);
  });

  it('404s for a lead outside the workspace', async () => {
    mockDb.lead.findFirst.mockResolvedValueOnce(null);
    const request = new NextRequest('http://localhost/api/crm/history/lead/ghost');
    const response = await getLeadHistoryRoute(request, {
      params: Promise.resolve({ leadId: 'ghost' }),
    });
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body.code).toBe('not_found');
  });
});

describe('GET /api/crm/history/pipeline', () => {
  it('returns the report for the default 30-day window', async () => {
    mockDb.lead.findMany.mockResolvedValue([
      { id: 'lead-1', userId: 'user-1', stage: 'contacted', createdAt: daysAgo(40) },
    ]);
    mockDb.leadStageHistory.findMany.mockResolvedValue([
      historyRow({ id: 'h-1', changedAt: daysAgo(10) }),
    ]);
    const response = await getPipelineHistoryRoute(
      new NextRequest('http://localhost/api/crm/history/pipeline')
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.report.range.days).toBe(30);
    expect(body.report.byCampaign).toEqual([]);
    expect(body.report.byCampaignNote).toContain('unavailable');
  });

  it('honors ?days= and rejects an invalid range', async () => {
    mockDb.lead.findMany.mockResolvedValue([]);
    const ok = await getPipelineHistoryRoute(
      new NextRequest('http://localhost/api/crm/history/pipeline?days=7')
    );
    expect((await ok.json()).report.range.days).toBe(7);

    const bad = await getPipelineHistoryRoute(
      new NextRequest('http://localhost/api/crm/history/pipeline?days=0')
    );
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('validation');
  });
});
