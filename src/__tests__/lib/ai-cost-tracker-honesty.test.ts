// ═══════════════════════════════════════════════════════════════════
// Regression Tests: AI cost tracking honesty (Mandate 5.4)
//
// CRITICAL HONESTY RULE under test:
//   - Never estimate cost and display it as measured.
//   - Where actual (provider-reported) pricing is unavailable, record
//     and report UNAVAILABLE — never a fabricated USD figure.
//
// Verifies:
//   - recordTokenUsage without a provider-reported cost writes NO
//     AiCostRecord row and reports the cost as unavailable.
//   - recordTokenUsage WITH a provider-reported cost writes exactly the
//     reported value (measured, not estimated).
//   - Spending views report unavailable (totalCost null) when no
//     measured costs exist — never a guessed total, never a fake 0.
//   - The planning estimator is explicitly labeled estimate:true and is
//     never surfaced by the measured-cost views.
//   - Budget alerts are based on the counted managed-AI inference
//     budget (request unit), never invented USD pricing; unconfigured
//     budgets report budgetConfigured:false.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAiCostRecordCreate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockAiCostRecordFindMany = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockOrgMemberFindFirst = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockProviderUsageEventCount = vi.hoisted(() => vi.fn().mockResolvedValue(0));
const mockProviderBudgetConfigFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock('@/lib/db', () => ({
  db: {
    aiCostRecord: {
      create: mockAiCostRecordCreate,
      findMany: mockAiCostRecordFindMany,
      aggregate: vi.fn().mockResolvedValue({ _sum: { costUsd: 0 } }),
    },
    orgMember: { findFirst: mockOrgMemberFindFirst },
    providerUsageEvent: { count: mockProviderUsageEventCount },
    providerBudgetConfig: { findUnique: mockProviderBudgetConfigFindUnique },
  },
}));

import {
  recordTokenUsage,
  getUserSpending,
  getCostBreakdown,
  checkBudgetAlert,
  estimateCostForPlanning,
} from '@/lib/ai-cost-tracker';

beforeEach(() => {
  mockAiCostRecordCreate.mockClear();
  mockAiCostRecordFindMany.mockReset();
  mockAiCostRecordFindMany.mockResolvedValue([]);
  mockOrgMemberFindFirst.mockReset();
  mockOrgMemberFindFirst.mockResolvedValue(null);
  mockProviderUsageEventCount.mockReset();
  mockProviderUsageEventCount.mockResolvedValue(0);
  mockProviderBudgetConfigFindUnique.mockReset();
  mockProviderBudgetConfigFindUnique.mockResolvedValue(null);
  delete process.env.MANAGED_AI_MONTHLY_LIMIT;
  delete process.env.MANAGED_AI_ENABLED;
});

// ─── Recording: measured vs unavailable ────────────────────────────

describe('recordTokenUsage — no fabricated costs', () => {
  it('writes NO cost row when the provider did not report a USD cost', async () => {
    const result = await recordTokenUsage({
      userId: 'u1',
      feature: 'chat',
      model: 'gpt-4',
      inputTokens: 1200,
      outputTokens: 300,
      requestId: 'req-no-cost',
    });

    expect(result.recorded).toBe(false);
    expect(mockAiCostRecordCreate).not.toHaveBeenCalled();
    // Cost is reported UNAVAILABLE — not an estimate, not a zero.
    expect(result.cost.available).toBe(false);
    expect(result.cost.totalCost).toBeNull();
    expect(result.cost.basis).toBe('unavailable');
  });

  it('explicitly passing null providerReportedCostUsd also records nothing', async () => {
    const result = await recordTokenUsage({
      userId: 'u1',
      feature: 'chat',
      model: 'gpt-4',
      inputTokens: 100,
      outputTokens: 20,
      requestId: 'req-null-cost',
      providerReportedCostUsd: null,
    });

    expect(result.recorded).toBe(false);
    expect(mockAiCostRecordCreate).not.toHaveBeenCalled();
  });

  it('writes EXACTLY the provider-reported cost when one exists (measured)', async () => {
    const result = await recordTokenUsage({
      userId: 'u1',
      feature: 'chat',
      model: 'gpt-4',
      inputTokens: 1200,
      outputTokens: 300,
      requestId: 'req-reported-cost',
      providerReportedCostUsd: 0.042,
    });

    expect(result.recorded).toBe(true);
    expect(mockAiCostRecordCreate).toHaveBeenCalledTimes(1);
    const written = mockAiCostRecordCreate.mock.calls[0][0] as { data: { costUsd: number; requestId: string } };
    // The persisted value is the provider-reported number, verbatim.
    expect(written.data.costUsd).toBe(0.042);
    expect(written.data.requestId).toBe('req-reported-cost');
    expect(result.cost.available).toBe(true);
    expect(result.cost.totalCost).toBe(0.042);
    expect(result.cost.basis).toBe('provider-reported');
  });
});

// ─── Spend views: unavailable, never invented ──────────────────────

describe('getUserSpending — unmeasured cost shows unavailable', () => {
  it('reports every window as unavailable with totalCost null when no measured rows exist', async () => {
    const spending = await getUserSpending('u1');

    expect(spending.costMeasurementAvailable).toBe(false);
    expect(spending.today.available).toBe(false);
    expect(spending.today.totalCost).toBeNull();
    expect(spending.thisWeek.available).toBe(false);
    expect(spending.thisWeek.totalCost).toBeNull();
    expect(spending.thisMonth.available).toBe(false);
    expect(spending.thisMonth.totalCost).toBeNull();
    // A "0 USD" figure would read as measured-zero; null keeps it honest.
    expect(spending.thisMonth.totalCost).not.toBe(0);
  });

  it('reports measured provider-reported totals when rows exist', async () => {
    mockAiCostRecordFindMany.mockResolvedValue([
      { costUsd: 0.01, inputTokens: 10, outputTokens: 5 },
      { costUsd: 0.02, inputTokens: 20, outputTokens: 5 },
    ]);

    const spending = await getUserSpending('u1');
    expect(spending.costMeasurementAvailable).toBe(true);
    expect(spending.thisMonth.available).toBe(true);
    expect(spending.thisMonth.totalCost).toBe(0.03);
    expect(spending.thisMonth.basis).toBe('provider-reported');
  });

  it('getCostBreakdown marks cost unavailability and keeps item costs null', async () => {
    const breakdown = await getCostBreakdown('u1');
    expect(breakdown.costMeasurementAvailable).toBe(false);
    expect(breakdown.totalCost).toBeNull();
    expect(breakdown.byFeature).toEqual([]);
    expect(breakdown.byModel).toEqual([]);
  });
});

// ─── Estimates are labeled, never surfaced as measured ─────────────

describe('estimateCostForPlanning — labeled estimates only', () => {
  it('returns an explicitly labeled estimate that is never persisted', async () => {
    const estimate = estimateCostForPlanning('gpt-4', 1000, 1000);
    expect(estimate.estimate).toBe(true);
    expect(estimate.totalCost).toBeGreaterThan(0);
    expect(estimate.note).toMatch(/Planning estimate only/i);
    // Estimating does NOT write any cost record.
    expect(mockAiCostRecordCreate).not.toHaveBeenCalled();
  });
});

// ─── Budget alerts: counted calls, not invented USD ────────────────

describe('checkBudgetAlert — counted-call basis', () => {
  it('reports budgetConfigured:false when no managed budget exists (no invented dollar default)', async () => {
    const alert = await checkBudgetAlert('u1');
    expect(alert.level).toBe('none');
    expect(alert.budgetConfigured).toBe(false);
    expect(alert.budgetLimit).toBeNull();
    expect(alert.unit).toBe('managed-ai-requests');
  });

  it('warns at >=80% of a configured managed budget (request counts)', async () => {
    process.env.MANAGED_AI_MONTHLY_LIMIT = '10';
    mockProviderUsageEventCount.mockResolvedValue(8); // 8/10 used

    const alert = await checkBudgetAlert('u1');
    expect(alert.level).toBe('warning');
    expect(alert.budgetConfigured).toBe(true);
    expect(alert.budgetLimit).toBe(10);
    expect(alert.currentSpend).toBe(8);
    expect(alert.unit).toBe('managed-ai-requests');
    expect(alert.message).toMatch(/8\/10 calls this month/);
  });

  it('goes critical at exhaustion of the configured managed budget', async () => {
    process.env.MANAGED_AI_MONTHLY_LIMIT = '5';
    mockProviderUsageEventCount.mockResolvedValue(5); // exhausted

    const alert = await checkBudgetAlert('u1');
    expect(alert.level).toBe('critical');
    expect(alert.currentSpend).toBe(5);
    expect(alert.message).toMatch(/budget exhausted/i);
  });
});
