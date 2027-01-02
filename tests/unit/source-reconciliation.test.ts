// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Provider Source Reconciliation (NEW-06, #240)
// Covers: matched/unmatched counting against a fully mocked db,
// orphan cost rows, null-requestId (unlinkable) rows, defensive
// duplicate counting (the service never assumes the @unique
// constraint), the 10k-row honest refusal (never partial counts),
// tenant scoping asserted through mock call args, the catalog entry
// shape (it must match its neighbors), and the metric computation's
// zero-state / too_large paths.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    // Only the reconciliation queries are exercised by this suite
    // (computeMetrics is always called with the single metric id).
    aiUsageEvent: { findMany: vi.fn(), groupBy: vi.fn() },
    aiCostRecord: { findMany: vi.fn(), groupBy: vi.fn() },
  },
}));

import {
  reconcileProviderSources,
  MAX_RECONCILE_ROWS,
  UNRECORDED_COST_ESTIMATE,
} from '@/lib/analytics/metrics/source-reconciliation';
import { computeMetrics } from '@/lib/analytics/metrics/metrics-computation';
import {
  METRIC_CATALOG,
  getMetricDefinition,
  AVAILABLE_METRIC_IDS,
} from '@/lib/analytics/metrics/metric-catalog';
import { db } from '@/lib/db';

const mockDb = db as any;

const ACTOR = { id: 'user-42', orgId: null };
const ACTOR_WITH_ORG = { id: 'user-42', orgId: 'org-7' };

const FROM = new Date('2026-01-01T00:00:00.000Z');
const TO = new Date('2026-01-31T00:00:00.000Z');

function usageRow(id: string, requestId: string) {
  return { id, requestId };
}
function costRow(id: string, requestId: string | null) {
  return { id, requestId };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.aiUsageEvent.findMany.mockResolvedValue([]);
  mockDb.aiCostRecord.findMany.mockResolvedValue([]);
});

describe('reconcileProviderSources — counting correctness (#240)', () => {
  it('counts matched, usageWithoutCost and orphan costWithoutUsage from the loaded rows', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([
      usageRow('u1', 'req-1'),
      usageRow('u2', 'req-2'),
      usageRow('u3', 'req-3'),
    ]);
    mockDb.aiCostRecord.findMany.mockResolvedValue([
      costRow('c1', 'req-1'),
      costRow('c2', 'req-2'),
      costRow('c3', 'orphan-1'),
      costRow('c4', 'orphan-2'),
    ]);

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });

    expect(report.status).toBe('ok');
    expect(report.matched).toBe(2);
    expect(report.usageWithoutCost).toBe(1);
    expect(report.costWithoutUsage).toBe(2);
    expect(report.usageRowsLoaded).toBe(3);
    expect(report.costRowsLoaded).toBe(4);
    expect(report.duplicateUsageRequestIds).toEqual([]);
    expect(report.duplicateCostKeys).toEqual([]);
    // invariant: matched + usageWithoutCost = usage rows loaded
    expect((report.matched ?? 0) + (report.usageWithoutCost ?? 0)).toBe(report.usageRowsLoaded);
  });

  it('returns the constant honesty marker for unrecorded cost (never an estimate)', async () => {
    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.unrecordedCostEstimate).toBe(UNRECORDED_COST_ESTIMATE);
    expect(report.unrecordedCostEstimate).toMatch(/^never estimated — see provider-spend separation/);
  });

  it('notes explain the linkage key and the observed-count semantics', async () => {
    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    const joined = report.notes.join(' ');
    expect(joined).toMatch(/AiUsageEvent\.requestId/);
    expect(joined).toMatch(/AiCostRecord\.requestId/);
    expect(joined).toMatch(/nullable/i);
    expect(joined).toMatch(/observed/i);
  });

  it('treats null-requestId cost rows as unlinkable — counted, explained, never guessed', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([usageRow('u1', 'req-1')]);
    mockDb.aiCostRecord.findMany.mockResolvedValue([
      costRow('c1', 'req-1'),
      costRow('c2', null),
      costRow('c3', null),
    ]);

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.matched).toBe(1);
    expect(report.costWithoutUsage).toBe(2); // the two unlinkable rows
    expect(report.duplicateCostKeys).toEqual([]); // null keys cannot duplicate
    expect(report.notes.join(' ')).toMatch(/null requestId — unlinkable/i);
    expect(report.notes.join(' ')).toMatch(/NOT proven orphans/i);
  });
});

describe('reconcileProviderSources — defensive duplicate counting', () => {
  it('counts duplicated usage requestIds even though the schema marks requestId @unique', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([
      usageRow('u1', 'req-dup'),
      usageRow('u2', 'req-dup'), // should be impossible — counted defensively
      usageRow('u3', 'req-solo'),
    ]);
    mockDb.aiCostRecord.findMany.mockResolvedValue([
      costRow('c1', 'req-dup'),
      costRow('c2', 'req-solo'),
    ]);

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.matched).toBe(3); // both duplicate rows AND the solo row still match their cost row
    expect(report.usageWithoutCost).toBe(0);
    expect(report.duplicateUsageRequestIds).toEqual(['req-dup']);
    expect(report.notes.join(' ')).toMatch(/@unique constraint should prevent/i);
  });

  it('counts duplicated cost keys and samples at most 10', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([usageRow('u1', 'req-1')]);
    // 12 duplicated cost keys + the one matching key
    const costRows = [costRow('c0', 'req-1')];
    for (let i = 0; i < 12; i += 1) {
      costRows.push(costRow(`ca${i}`, `dup-${i}`));
      costRows.push(costRow(`cb${i}`, `dup-${i}`));
    }
    mockDb.aiCostRecord.findMany.mockResolvedValue(costRows);

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.matched).toBe(1);
    expect(report.costWithoutUsage).toBe(24); // 12 duplicated keys × 2 rows, none match usage
    expect(report.duplicateCostKeys).toHaveLength(10); // bounded sample
    expect(report.duplicateCostKeys.every((key) => key.startsWith('dup-'))).toBe(true);
  });
});

describe('reconcileProviderSources — honest bounds (never partial)', () => {
  it('refuses with a too_large report when usage rows exceed the bound', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue(
      Array.from({ length: MAX_RECONCILE_ROWS + 1 }, (_, i) => usageRow(`u${i}`, `req-${i}`))
    );
    mockDb.aiCostRecord.findMany.mockResolvedValue([costRow('c1', 'req-1')]);

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.status).toBe('too_large');
    expect(report.matched).toBeNull();
    expect(report.usageWithoutCost).toBeNull();
    expect(report.costWithoutUsage).toBeNull();
    expect(report.duplicateUsageRequestIds).toEqual([]);
    expect(report.duplicateCostKeys).toEqual([]);
    expect(report.reason).toMatch(/more than 10000 usage events/i);
    expect(report.reason).toMatch(/never a partial|refuses to report partial/i);
  });

  it('refuses when cost rows exceed the bound (cost side alone)', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([usageRow('u1', 'req-1')]);
    mockDb.aiCostRecord.findMany.mockResolvedValue(
      Array.from({ length: MAX_RECONCILE_ROWS + 1 }, (_, i) => costRow(`c${i}`, `req-${i}`))
    );

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.status).toBe('too_large');
    expect(report.matched).toBeNull();
    expect(report.reason).toMatch(/cost records/i);
  });

  it('still reconciles at exactly the bound (the boundary is inclusive)', async () => {
    const rows = Array.from({ length: MAX_RECONCILE_ROWS }, (_, i) => usageRow(`u${i}`, `req-${i}`));
    mockDb.aiUsageEvent.findMany.mockResolvedValue(rows);
    mockDb.aiCostRecord.findMany.mockResolvedValue(rows.map((r) => costRow(`c-${r.id}`, r.requestId)));

    const report = await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });
    expect(report.status).toBe('ok');
    expect(report.matched).toBe(MAX_RECONCILE_ROWS);
    expect(report.usageWithoutCost).toBe(0);
    expect(report.costWithoutUsage).toBe(0);
  });
});

describe('reconcileProviderSources — tenant scoping and window', () => {
  it('scopes both queries to the caller userId only (asserted through the where clauses)', async () => {
    await reconcileProviderSources({ actor: ACTOR, from: FROM, to: TO });

    const usageArgs = mockDb.aiUsageEvent.findMany.mock.calls[0][0];
    expect(usageArgs.where).toEqual({ userId: 'user-42', createdAt: { gte: FROM, lte: TO } });
    const costArgs = mockDb.aiCostRecord.findMany.mock.calls[0][0];
    expect(costArgs.where).toEqual({ userId: 'user-42', createdAt: { gte: FROM, lte: TO } });
    // bounded loads — the probe is MAX + 1 rows
    expect(usageArgs.take).toBe(MAX_RECONCILE_ROWS + 1);
    expect(costArgs.take).toBe(MAX_RECONCILE_ROWS + 1);
  });

  it('never widens scope for an org-bound actor (the models have no orgId column)', async () => {
    const report = await reconcileProviderSources({ actor: ACTOR_WITH_ORG, from: FROM, to: TO });
    for (const call of [
      mockDb.aiUsageEvent.findMany.mock.calls[0],
      mockDb.aiCostRecord.findMany.mock.calls[0],
    ]) {
      expect(call[0].where.userId).toBe('user-42');
      expect(call[0].where.orgId).toBeUndefined();
      expect(call[0].where.OR).toBeUndefined();
    }
    expect(report.notes.join(' ')).toMatch(/userId only/i);
  });

  it('derives the window from windowDays (default 30) and reports it', async () => {
    const report = await reconcileProviderSources({ actor: ACTOR, windowDays: 7 });
    const where = mockDb.aiUsageEvent.findMany.mock.calls[0][0].where;
    const spanDays = (where.createdAt.lte.getTime() - where.createdAt.gte.getTime()) / (24 * 60 * 60 * 1000);
    expect(spanDays).toBeGreaterThan(6.99);
    expect(spanDays).toBeLessThan(7.01);
    expect(report.window.windowDays).toBe(7);
    expect(report.window.from).toBe(where.createdAt.gte.toISOString());
    expect(report.window.to).toBe(where.createdAt.lte.toISOString());
  });

  it('defaults to a 30-day window when windowDays is omitted or invalid', async () => {
    await reconcileProviderSources({ actor: ACTOR });
    let where = mockDb.aiUsageEvent.findMany.mock.calls[0][0].where;
    let spanDays = (where.createdAt.lte.getTime() - where.createdAt.gte.getTime()) / (24 * 60 * 60 * 1000);
    expect(spanDays).toBeGreaterThanOrEqual(29.99);
    expect(spanDays).toBeLessThanOrEqual(30.01);

    await reconcileProviderSources({ actor: ACTOR, windowDays: Number.NaN });
    where = mockDb.aiUsageEvent.findMany.mock.calls[1][0].where;
    spanDays = (where.createdAt.lte.getTime() - where.createdAt.gte.getTime()) / (24 * 60 * 60 * 1000);
    expect(spanDays).toBeGreaterThanOrEqual(29.99);
    expect(spanDays).toBeLessThanOrEqual(30.01);
  });
});

describe('provider_source_reconciliation catalog entry', () => {
  it('exists with the exact shape of its neighbors', () => {
    const def = getMetricDefinition('provider_source_reconciliation');
    expect(def).toBeDefined();
    expect(def?.id).toBe('provider_source_reconciliation');
    expect(def?.label.length).toBeGreaterThan(0);
    expect(def?.description.length).toBeGreaterThan(0);
    expect(def?.category).toBe('providers');
    expect(def?.formula.length).toBeGreaterThan(10);
    expect(def?.formula).toMatch(/AiUsageEvent\.requestId/);
    expect(def?.formula).toMatch(/AiCostRecord\.requestId/);
    expect(Array.isArray(def?.sources)).toBe(true);
    expect(def?.sources.length).toBeGreaterThan(0);
    expect(def?.dedupKey.length).toBeGreaterThan(5);
    expect(def?.observed).toBe(true); // OBSERVED counts, not derived
    expect(def?.unit).toBe('distribution');
    expect(def?.filters.scope).toBe('user_only');
    expect(def?.filters.dateRange).toBe(true);
    expect(def?.available).toBe(true);
    expect(def?.unavailableReason).toBeUndefined();
    expect(AVAILABLE_METRIC_IDS).toContain('provider_source_reconciliation');
  });

  it('grew the catalog by exactly one entry (32 total, ids still unique)', () => {
    expect(METRIC_CATALOG.length).toBe(32);
    expect(new Set(METRIC_CATALOG.map((m) => m.id)).size).toBe(32);
  });
});

describe('provider_source_reconciliation metric computation', () => {
  it('returns an honest zero-state distribution when no rows exist (0s are observed counts)', async () => {
    const result = await computeMetrics({
      userId: 'u1',
      from: FROM,
      to: TO,
      metricIds: ['provider_source_reconciliation'],
    });

    expect(result.unavailable).toHaveLength(0);
    const metric = result.metrics[0];
    expect(metric.id).toBe('provider_source_reconciliation');
    expect(metric.observed).toBe(true);
    expect(metric.unit).toBe('distribution');
    expect(metric.value).toEqual({
      matched: 0,
      usage_without_cost: 0,
      cost_without_usage: 0,
      duplicate_usage_request_ids: 0,
      duplicate_cost_keys: 0,
    });
    expect(metric.note).toMatch(/AiUsageEvent\.requestId/);
    expect(metric.note).toMatch(/reconciliation/i);
  });

  it('computes observed counts from real rows, tenant-scoped', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue([
      usageRow('u1', 'req-1'),
      usageRow('u2', 'req-2'),
    ]);
    mockDb.aiCostRecord.findMany.mockResolvedValue([
      costRow('c1', 'req-1'),
      costRow('c2', 'req-2'),
      costRow('c3', 'orphan-9'),
    ]);

    const result = await computeMetrics({
      userId: 'u1',
      from: FROM,
      to: TO,
      metricIds: ['provider_source_reconciliation'],
    });

    expect(result.metrics[0].value).toEqual({
      matched: 2,
      usage_without_cost: 0,
      cost_without_usage: 1,
      duplicate_usage_request_ids: 0,
      duplicate_cost_keys: 0,
    });
    // tenant scoping flows through the handler
    expect(mockDb.aiUsageEvent.findMany.mock.calls[0][0].where.userId).toBe('u1');
    expect(mockDb.aiCostRecord.findMany.mock.calls[0][0].where.userId).toBe('u1');
  });

  it('is honestly null (not a guessed 0) when the window exceeds the row bound', async () => {
    mockDb.aiUsageEvent.findMany.mockResolvedValue(
      Array.from({ length: MAX_RECONCILE_ROWS + 1 }, (_, i) => usageRow(`u${i}`, `req-${i}`))
    );

    const result = await computeMetrics({
      userId: 'u1',
      from: FROM,
      to: TO,
      metricIds: ['provider_source_reconciliation'],
    });

    expect(result.metrics[0].value).toBeNull();
    expect(result.metrics[0].note).toMatch(/more than 10000/i);
    expect(result.unavailable).toHaveLength(0); // honest null value, not a failure
  });
});
