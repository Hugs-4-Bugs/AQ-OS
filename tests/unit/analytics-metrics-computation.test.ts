// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Metrics Computation (NEW-06)
// Covers: per-category computation against mocked db (groupBy/
// findMany/count/aggregate), correct formulas, tenant scoping on every
// query, date window filtering, dedupKey behavior, observed/derived
// labeling, zero-denominator honesty, and the unavailable path.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    lead: { count: vi.fn(), groupBy: vi.fn() },
    leadActivity: { findMany: vi.fn(), groupBy: vi.fn() },
    researchJob: { count: vi.fn() },
    outreachMessage: { count: vi.fn(), findMany: vi.fn() },
    emailBounce: { count: vi.fn() },
    meeting: { groupBy: vi.fn() },
    deal: { count: vi.fn(), aggregate: vi.fn() },
    creditsLedger: { aggregate: vi.fn() },
    autopilotRun: { count: vi.fn() },
    agentApproval: { count: vi.fn() },
    aiUsageEvent: { groupBy: vi.fn(), findMany: vi.fn() },
    aiCostRecord: { groupBy: vi.fn(), findMany: vi.fn() },
  },
}));

import { computeMetrics, getMetricsCatalogSummary } from '@/lib/analytics/metrics/metrics-computation';
import { db } from '@/lib/db';

const mockDb = db as any;

const FROM = new Date('2026-01-01T00:00:00.000Z');
const TO = new Date('2026-02-01T00:00:00.000Z');

function expectWindow(where: Record<string, any>, field = 'createdAt') {
  expect(where[field].gte instanceof Date).toBe(true);
  expect(where[field].gte.toISOString()).toBe(FROM.toISOString());
  expect(where[field].lte instanceof Date).toBe(true);
  expect(where[field].lte.toISOString()).toBe(TO.toISOString());
}

beforeEach(() => {
  vi.clearAllMocks();
  // Safe defaults: empty results everywhere.
  mockDb.lead.count.mockResolvedValue(0);
  mockDb.lead.groupBy.mockResolvedValue([]);
  mockDb.leadActivity.findMany.mockResolvedValue([]);
  mockDb.leadActivity.groupBy.mockResolvedValue([]);
  mockDb.researchJob.count.mockResolvedValue(0);
  mockDb.outreachMessage.count.mockResolvedValue(0);
  mockDb.outreachMessage.findMany.mockResolvedValue([]);
  mockDb.emailBounce.count.mockResolvedValue(0);
  mockDb.meeting.groupBy.mockResolvedValue([]);
  mockDb.deal.count.mockResolvedValue(0);
  mockDb.deal.aggregate.mockResolvedValue({ _sum: { finalPrice: null } });
  mockDb.creditsLedger.aggregate.mockResolvedValue({ _sum: { credits: null } });
  mockDb.autopilotRun.count.mockResolvedValue(0);
  mockDb.agentApproval.count.mockResolvedValue(0);
  mockDb.aiUsageEvent.groupBy.mockResolvedValue([]);
  mockDb.aiCostRecord.groupBy.mockResolvedValue([]);
  // provider_source_reconciliation (#240) loads bounded rows from both
  // AI telemetry sources.
  mockDb.aiUsageEvent.findMany.mockResolvedValue([]);
  mockDb.aiCostRecord.findMany.mockResolvedValue([]);
});

// ── Discovery ──────────────────────────────────────────────────────

describe('discovery metrics', () => {
  it('discovery_leads_created counts tenant-scoped leads in the window', async () => {
    mockDb.lead.count.mockResolvedValue(42);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['discovery_leads_created'] });

    expect(result.metrics[0].value).toBe(42);
    expect(result.metrics[0].observed).toBe(true);
    expect(result.metrics[0].unit).toBe('count');
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'u1', createdAt: { gte: FROM, lte: TO } });
    expectWindow(where);
  });

  it('discovery_leads_created uses the workspace OR scope when orgId is present', async () => {
    await computeMetrics({
      userId: 'u1', orgId: 'org1', from: FROM, to: TO, metricIds: ['discovery_leads_created'],
    });
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where.OR).toEqual([{ userId: 'u1' }, { orgId: 'org1' }]);
    expectWindow(where);
  });

  it('discovery_volume_by_source groups by source and reports counts', async () => {
    mockDb.lead.groupBy.mockResolvedValue([
      { source: 'auto_discovery', _count: { _all: 7 } },
      { source: null, _count: { _all: 2 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['discovery_volume_by_source'] });
    expect(result.metrics[0].value).toEqual({ auto_discovery: 7, unknown: 2 });
    const groupByArgs = mockDb.lead.groupBy.mock.calls[0][0];
    expect(groupByArgs.by).toEqual(['source']);
    expectWindow(groupByArgs.where);
  });
});

// ── Research ───────────────────────────────────────────────────────

describe('research metrics', () => {
  it('research_completion_rate = completed / total (derived, user-scoped)', async () => {
    mockDb.researchJob.count.mockImplementation(async ({ where }: any) =>
      where.status === 'completed' ? 3 : 4
    );
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['research_completion_rate'] });
    expect(result.metrics[0].value).toBe(0.75);
    expect(result.metrics[0].observed).toBe(false);

    const calls = mockDb.researchJob.count.mock.calls;
    for (const call of calls) {
      expect(call[0].where.userId).toBe('u1');
      expect(call[0].where.orgId).toBeUndefined();
      expectWindow(call[0].where);
    }
  });

  it('research_failure_rate = failed / total and null when no jobs exist', async () => {
    mockDb.researchJob.count.mockImplementation(async ({ where }: any) =>
      where.status === 'failed' ? 1 : 8
    );
    const withJobs = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['research_failure_rate'] });
    expect(withJobs.metrics[0].value).toBe(0.125);

    mockDb.researchJob.count.mockResolvedValue(0);
    const empty = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['research_failure_rate'] });
    expect(empty.metrics[0].value).toBeNull();
    expect(empty.metrics[0].note).toMatch(/no rate computed/i);
  });
});

// ── Gaps ───────────────────────────────────────────────────────────

describe('gap analysis metrics', () => {
  it('gaps_identified_total sums recorded gapCounts and dedupes duplicate activity ids', async () => {
    mockDb.leadActivity.findMany.mockResolvedValue([
      { id: 'a1', metadata: JSON.stringify({ gapCount: 5 }) },
      { id: 'a1', metadata: JSON.stringify({ gapCount: 5 }) }, // duplicate row (replayed)
      { id: 'a2', metadata: JSON.stringify({ gapCount: 3 }) },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['gaps_identified_total'] });
    expect(result.metrics[0].value).toBe(8); // NOT 13
    const where = mockDb.leadActivity.findMany.mock.calls[0][0].where;
    expect(where.type).toBe('gap_analysis_completed');
    expect(where.userId).toBe('u1');
    expectWindow(where);
  });

  it('avg_gaps_per_analyzed_lead = gaps / distinct analyzed leads', async () => {
    mockDb.leadActivity.findMany.mockResolvedValue([
      { id: 'a1', leadId: 'lead-1', metadata: JSON.stringify({ gapCount: 4 }) },
      { id: 'a2', leadId: 'lead-2', metadata: JSON.stringify({ gapCount: 6 }) },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['avg_gaps_per_analyzed_lead'] });
    expect(result.metrics[0].value).toBe(5);
    expect(result.metrics[0].observed).toBe(false);
  });

  it('avg_gaps_per_analyzed_lead is null with an honest note when no analyses exist', async () => {
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['avg_gaps_per_analyzed_lead'] });
    expect(result.metrics[0].value).toBeNull();
    expect(result.metrics[0].note).toMatch(/no average computed/i);
  });

  it('corrupted metadata contributes 0 instead of crashing', async () => {
    mockDb.leadActivity.findMany.mockResolvedValue([
      { id: 'a1', metadata: 'not-json{{{' },
      { id: 'a2', metadata: JSON.stringify({ gapCount: 2 }) },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['gaps_identified_total'] });
    expect(result.metrics[0].value).toBe(2);
  });
});

// ── Scoring ────────────────────────────────────────────────────────

describe('score distribution', () => {
  it('buckets reply scores into the five documented buckets', async () => {
    mockDb.lead.groupBy.mockResolvedValue([
      { replyScore: 0, _count: { _all: 10 } },
      { replyScore: 15, _count: { _all: 5 } },
      { replyScore: 21, _count: { _all: 2 } },
      { replyScore: 55, _count: { _all: 1 } },
      { replyScore: 81, _count: { _all: 3 } },
      { replyScore: 100, _count: { _all: 1 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['score_distribution_buckets'] });
    expect(result.metrics[0].value).toEqual({
      '0_20': 15,
      '21_40': 2,
      '41_60': 1,
      '61_80': 0,
      '81_100': 4,
    });
  });
});

// ── Outreach + email + replies ──────────────────────────────────────

describe('outreach and email metrics', () => {
  it('outreach drafts/approved/rate compute from OutreachMessage statuses', async () => {
    mockDb.outreachMessage.count.mockImplementation(async ({ where }: any) =>
      where.status ? 6 : 10
    );
    const result = await computeMetrics({
      userId: 'u1', from: FROM, to: TO,
      metricIds: ['outreach_drafts_created', 'outreach_approved', 'outreach_approval_rate'],
    });
    const byId = new Map(result.metrics.map((m) => [m.id, m]));
    expect(byId.get('outreach_drafts_created')?.value).toBe(10);
    expect(byId.get('outreach_approved')?.value).toBe(6);
    expect(byId.get('outreach_approval_rate')?.value).toBe(0.6);
    expect(byId.get('outreach_approval_rate')?.observed).toBe(false);

    for (const call of mockDb.outreachMessage.count.mock.calls) {
      expect(call[0].where.userId).toBe('u1');
      expectWindow(call[0].where);
    }
  });

  it('emails_sent filters on channel=email, send statuses and sentAt', async () => {
    mockDb.outreachMessage.count.mockResolvedValue(50);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['emails_sent'] });
    expect(result.metrics[0].value).toBe(50);
    const where = mockDb.outreachMessage.count.mock.calls[0][0].where;
    expect(where.channel).toBe('email');
    expect(where.status.in).toEqual(['sent', 'delivered', 'opened', 'replied', 'bounced']);
    expectWindow(where, 'sentAt');
  });

  it('email_bounce_rate = hard_bounces / emails_sent', async () => {
    mockDb.outreachMessage.count.mockResolvedValue(200);
    mockDb.emailBounce.count.mockResolvedValue(5);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['email_bounce_rate'] });
    expect(result.metrics[0].value).toBe(0.025);
    const bounceWhere = mockDb.emailBounce.count.mock.calls[0][0].where;
    expect(bounceWhere).toEqual({ userId: 'u1', bounceType: 'hard', createdAt: { gte: FROM, lte: TO } });
  });

  it('email_bounce_rate is null (not 0%) when no emails were sent', async () => {
    mockDb.outreachMessage.count.mockResolvedValue(0);
    mockDb.emailBounce.count.mockResolvedValue(3);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['email_bounce_rate'] });
    expect(result.metrics[0].value).toBeNull();
    expect(result.metrics[0].note).toMatch(/no bounce rate computed/i);
  });

  it('reply_rate = replied / sent over the same send cohort', async () => {
    mockDb.outreachMessage.count.mockImplementation(async ({ where }: any) =>
      where.status === 'replied' ? 9 : 60
    );
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['reply_rate'] });
    expect(result.metrics[0].value).toBe(0.15);
    const replyWhere = mockDb.outreachMessage.count.mock.calls.find(
      (call: any[]) => call[0].where.status === 'replied'
    )?.[0].where;
    expect(replyWhere.sentAt).toBeDefined();
  });

  it('replies_by_classification groups intents from reply_classified metadata', async () => {
    mockDb.leadActivity.findMany.mockResolvedValue([
      { id: 'r1', metadata: JSON.stringify({ intent: 'interested' }) },
      { id: 'r2', metadata: JSON.stringify({ intent: 'interested' }) },
      { id: 'r2', metadata: JSON.stringify({ intent: 'interested' }) }, // duplicate id
      { id: 'r3', metadata: JSON.stringify({ intent: 'out_of_office' }) },
      { id: 'r4', metadata: 'corrupt' },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['replies_by_classification'] });
    expect(result.metrics[0].value).toEqual({ interested: 2, out_of_office: 1, unclassified: 1 });
  });
});

// ── Meetings + pipeline ─────────────────────────────────────────────

describe('meeting and pipeline metrics', () => {
  it('meeting_conversion_rate = completed / ever-scheduled (pending_approval excluded)', async () => {
    mockDb.meeting.groupBy.mockResolvedValue([
      { status: 'completed', _count: { _all: 4 } },
      { status: 'scheduled', _count: { _all: 4 } },
      { status: 'cancelled', _count: { _all: 2 } },
      { status: 'pending_approval', _count: { _all: 10 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['meeting_conversion_rate'] });
    // denominator: 4+4+2 = 10 scheduled, pending_approval excluded
    expect(result.metrics[0].value).toBe(0.4);
    const where = mockDb.meeting.groupBy.mock.calls[0][0].where;
    expect(where.userId).toBe('u1');
    expectWindow(where);
  });

  it('pipeline_conversion_rate = won / (won + lost)', async () => {
    mockDb.deal.count.mockImplementation(async ({ where }: any) =>
      where.status?.in?.includes('won') || where.status?.in?.includes('closed_won') ? 6 : 4
    );
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['pipeline_conversion_rate', 'deals_won', 'deals_lost'] });
    const byId = new Map(result.metrics.map((m) => [m.id, m]));
    expect(byId.get('deals_won')?.value).toBe(6);
    expect(byId.get('deals_lost')?.value).toBe(4);
    expect(byId.get('pipeline_conversion_rate')?.value).toBe(0.6);
  });

  it('pipeline_stage_counts groups leads by stage', async () => {
    mockDb.lead.groupBy.mockResolvedValue([
      { stage: 'discovered', _count: { _all: 12 } },
      { stage: 'contacted', _count: { _all: 5 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['pipeline_stage_counts'] });
    expect(result.metrics[0].value).toEqual({ contacted: 5, discovered: 12 });
  });

  it('deal_values_won sums finalPrice (derived, with currency caveat)', async () => {
    mockDb.deal.aggregate.mockResolvedValue({ _sum: { finalPrice: 12500.5 } });
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['deal_values_won'] });
    expect(result.metrics[0].value).toBe(12500.5);
    expect(result.metrics[0].observed).toBe(false);
    expect(result.metrics[0].unit).toBe('currency');
    expect(result.metrics[0].note).toMatch(/currency/i);
    const where = mockDb.deal.aggregate.mock.calls[0][0].where;
    expect(where.userId).toBe('u1');
    expect(where.status.in).toContain('closed_won');
  });

  it('deal_values_won reports 0 when no finalPrice recorded (null sum)', async () => {
    mockDb.deal.aggregate.mockResolvedValue({ _sum: { finalPrice: null } });
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['deal_values_won'] });
    expect(result.metrics[0].value).toBe(0);
  });
});

// ── Team activity / credits / autopilot / providers ────────────────

describe('team activity, credits, autopilot and provider metrics', () => {
  it('team_activity_totals groups by userId with the team:read permission', async () => {
    mockDb.leadActivity.groupBy.mockResolvedValue([
      { userId: 'u1', _count: { _all: 30 } },
      { userId: 'u2', _count: { _all: 10 } },
      { userId: null, _count: { _all: 2 } },
    ]);
    const result = await computeMetrics({
      userId: 'u1', from: FROM, to: TO, metricIds: ['team_activity_totals'],
      permissions: { teamRead: true },
    });
    expect(result.metrics[0].value).toEqual({ u1: 30, u2: 10, unassigned: 2 });
  });

  it('team_activity_totals is unavailable without team:read (never silently scoped)', async () => {
    const result = await computeMetrics({
      userId: 'u1', from: FROM, to: TO, metricIds: ['team_activity_totals'],
      permissions: { teamRead: false },
    });
    expect(result.metrics).toHaveLength(0);
    expect(result.unavailable[0].id).toBe('team_activity_totals');
    expect(result.unavailable[0].reason).toMatch(/team:read/);
    expect(mockDb.leadActivity.groupBy).not.toHaveBeenCalled();
  });

  it('credits_consumed is the negated sum of deduction rows only', async () => {
    mockDb.creditsLedger.aggregate.mockResolvedValue({ _sum: { credits: -75 } });
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['credits_consumed'] });
    expect(result.metrics[0].value).toBe(75);
    expect(result.metrics[0].observed).toBe(false);
    const where = mockDb.creditsLedger.aggregate.mock.calls[0][0].where;
    expect(where).toEqual({ userId: 'u1', credits: { lt: 0 }, createdAt: { gte: FROM, lte: TO } });
  });

  it('autopilot runs and approvals count user-scoped rows', async () => {
    mockDb.autopilotRun.count.mockResolvedValue(9);
    mockDb.agentApproval.count.mockResolvedValue(4);
    const result = await computeMetrics({
      userId: 'u1', from: FROM, to: TO, metricIds: ['autopilot_runs_total', 'autopilot_approvals'],
    });
    const byId = new Map(result.metrics.map((m) => [m.id, m]));
    expect(byId.get('autopilot_runs_total')?.value).toBe(9);
    expect(byId.get('autopilot_approvals')?.value).toBe(4);
    expect(mockDb.agentApproval.count.mock.calls[0][0].where.requestedAt).toBeDefined();
    expect(mockDb.autopilotRun.count.mock.calls[0][0].where.userId).toBe('u1');
  });

  it('provider_usage_by_type groups usage events by provider', async () => {
    mockDb.aiUsageEvent.groupBy.mockResolvedValue([
      { provider: 'z-ai', _count: { _all: 120 } },
      { provider: 'openai', _count: { _all: 30 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['provider_usage_by_type'] });
    expect(result.metrics[0].value).toEqual({ 'openai': 30, 'z-ai': 120 });
  });

  it('provider_cost_estimate sums recorded costUsd per model (derived estimate)', async () => {
    mockDb.aiCostRecord.groupBy.mockResolvedValue([
      { model: 'glm-4.6', _sum: { costUsd: 12.5 } },
      { model: 'gpt-4', _sum: { costUsd: 3.25 } },
    ]);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['provider_cost_estimate'] });
    expect(result.metrics[0].value).toEqual({ 'glm-4.6': 12.5, 'gpt-4': 3.25 });
    expect(result.metrics[0].observed).toBe(false);
    expect(result.metrics[0].note).toMatch(/no price is invented/i);
  });
});

// ── Data quality ───────────────────────────────────────────────────

describe('data quality metrics', () => {
  it('lead_data_freshness = touched / population', async () => {
    mockDb.lead.count.mockImplementation(async ({ where }: any) =>
      where.updatedAt ? 25 : 100
    );
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['lead_data_freshness'] });
    expect(result.metrics[0].value).toBe(0.25);
    const touchedWhere = mockDb.lead.count.mock.calls.find((c: any[]) => c[0].where.updatedAt)?.[0].where;
    expect(touchedWhere.isActive).toBe(true);
    expectWindow(touchedWhere, 'updatedAt');
  });

  it('leads_with_complete_contact_data requires email AND phone', async () => {
    mockDb.lead.count.mockResolvedValue(17);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['leads_with_complete_contact_data'] });
    expect(result.metrics[0].value).toBe(17);
    const where = mockDb.lead.count.mock.calls[0][0].where;
    expect(where.email).toEqual({ not: null });
    expect(where.phone).toEqual({ not: null });
  });
});

// ── Unavailable paths + window guards ───────────────────────────────

describe('unavailable paths and input guards', () => {
  it('catalog-unavailable metrics (reputation, warmup) come back with their reason', async () => {
    const result = await computeMetrics({
      userId: 'u1', from: FROM, to: TO, metricIds: ['sender_reputation', 'email_warmup_progress'],
    });
    expect(result.metrics).toHaveLength(0);
    expect(result.unavailable).toHaveLength(2);
    expect(result.unavailable.find((u) => u.id === 'sender_reputation')?.reason).toMatch(/no sender-reputation feed/i);
    expect(result.unavailable.find((u) => u.id === 'email_warmup_progress')?.reason).toMatch(/NOT implemented/i);
  });

  it('unknown metric ids are reported unavailable, not guessed', async () => {
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['made_up_metric'] });
    expect(result.metrics).toHaveLength(0);
    expect(result.unavailable[0].id).toBe('made_up_metric');
    expect(result.unavailable[0].reason).toMatch(/unknown metric id/i);
  });

  it('a failing query lands in unavailable with the error — never a value', async () => {
    mockDb.lead.count.mockRejectedValue(new Error('database unavailable'));
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['discovery_leads_created'] });
    expect(result.metrics).toHaveLength(0);
    expect(result.unavailable[0].reason).toMatch(/database unavailable/i);
  });

  it('rejects an invalid window (from after to)', async () => {
    await expect(
      computeMetrics({ userId: 'u1', from: new Date('2026-03-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') })
    ).rejects.toThrow(/from must be <= to/i);
  });

  it('computing all metrics by default covers every available catalog entry', async () => {
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, permissions: { teamRead: true } });
    expect(result.metrics.length + result.unavailable.length).toBe(30);
  });

  it('every computed metric carries window + computedAt + catalog observed flag', async () => {
    mockDb.lead.count.mockResolvedValue(3);
    const result = await computeMetrics({ userId: 'u1', from: FROM, to: TO, metricIds: ['discovery_leads_created'] });
    const metric = result.metrics[0];
    expect(metric.computedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(metric.window.from).toBe(FROM.toISOString());
    expect(metric.window.to).toBe(TO.toISOString());
    expect(result.window.from).toBe(FROM.toISOString());
  });
});

// ── Catalog summary ────────────────────────────────────────────────

describe('getMetricsCatalogSummary', () => {
  it('summarizes total/available/unavailable and categories', () => {
    const summary = getMetricsCatalogSummary();
    expect(summary.total).toBeGreaterThan(30);
    expect(summary.available).toBe(summary.total - summary.unavailable);
    expect(summary.unavailable).toBeGreaterThanOrEqual(2);
    const categoryIds = summary.categories.flatMap((c) => c.metricIds);
    expect(new Set(categoryIds).size).toBe(summary.total);
    for (const category of summary.categories) {
      expect(category.total).toBe(category.metricIds.length);
    }
  });
});
