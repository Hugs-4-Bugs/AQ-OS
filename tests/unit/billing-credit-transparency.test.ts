// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Credit Transparency (NEW-10)
// ═══════════════════════════════════════════════════════════════════
// Covers: action costs from the real constants, balance delegation,
// bounded consumption history, explainRejection for allowed /
// insufficient-credits / plan-gated cases (existing check functions
// mocked at their boundary), and provider-spend separation including
// the honest notAvailable path.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    creditsLedger: { findMany: vi.fn(), count: vi.fn() },
    aiUsageEvent: { findMany: vi.fn() },
    aiCostRecord: { findMany: vi.fn() },
  },
}));

// Partial mock: the cost constants stay REAL; only the two service
// functions the transparency layer delegates to are controlled.
vi.mock('@/lib/credit-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/credit-service')>();
  return {
    ...actual,
    getCreditBalance: vi.fn(),
    checkCreditSufficiency: vi.fn(),
  };
});

// Partial mock: entitlement functions stay REAL; only plan resolution
// (which hits the db) is controlled.
vi.mock('@/lib/entitlement-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlement-service')>();
  return { ...actual, resolveUserPlan: vi.fn() };
});

import { db } from '@/lib/db';
import {
  CREDIT_COSTS,
  getCreditBalance as serviceGetCreditBalance,
  checkCreditSufficiency,
} from '@/lib/credit-service';
import { ACTION_LABELS, CREDIT_COSTS as DISPLAY_CREDIT_COSTS } from '@/lib/credit-costs';
import { resolveUserPlan } from '@/lib/entitlement-service';
import {
  explainRejection,
  getActionCosts,
  getConsumptionHistory,
  getCreditBalance,
  getProviderSpendSeparation,
  HISTORY_MAX_LIMIT,
} from '@/lib/billing/credit-transparency';

const mockDbAny = db as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
const mockResolveUserPlan = vi.mocked(resolveUserPlan);
const mockGetServiceBalance = vi.mocked(serviceGetCreditBalance);
const mockSufficiency = vi.mocked(checkCreditSufficiency);

beforeEach(() => {
  vi.clearAllMocks();
  mockResolveUserPlan.mockResolvedValue({ plan: 'pro', source: 'db' });
  mockGetServiceBalance.mockResolvedValue({
    total: 120,
    monthly: 100,
    rollover: 10,
    addons: 10,
    plan: 'pro',
  });
  mockSufficiency.mockResolvedValue({ sufficient: true, balance: 120, shortfall: 0 });
  mockDbAny.creditsLedger.findMany.mockResolvedValue([]);
  mockDbAny.creditsLedger.count.mockResolvedValue(0);
  mockDbAny.aiUsageEvent.findMany.mockResolvedValue([]);
  mockDbAny.aiCostRecord.findMany.mockResolvedValue([]);
});

// ── Action costs ────────────────────────────────────────────────────

describe('getActionCosts', () => {
  it('lists every priced action from the enforced constant', () => {
    const { actions } = getActionCosts();
    expect(actions.map((a) => a.action).sort()).toEqual(Object.keys(CREDIT_COSTS).sort());
    expect(actions).toHaveLength(8);
  });

  it('credits equal the enforced CREDIT_COSTS value for every action', () => {
    const { actions } = getActionCosts();
    for (const action of actions) {
      expect(action.credits).toBe(CREDIT_COSTS[action.action]);
    }
  });

  it('labels come from the approved ACTION_LABELS constant', () => {
    const { actions } = getActionCosts();
    for (const action of actions) {
      expect(action.label).toBe(ACTION_LABELS[action.action]);
    }
  });

  it('display costs come from the client display constant (both imported, zero invented)', () => {
    const { actions } = getActionCosts();
    for (const action of actions) {
      expect(action.displayCost).toBe(DISPLAY_CREDIT_COSTS[action.action]);
    }
  });

  it('divergence between enforced and display constants is flagged, not hidden', () => {
    const { actions } = getActionCosts();
    const deep = actions.find((a) => a.action === 'deep_analysis')!;
    expect(deep.credits).toBe(5); // enforced
    expect(deep.displayCost).toBe(1.5); // display constant
    expect(deep.displayCostDiverges).toBe(true);
  });

  it('every action carries a plain-English description and its source', () => {
    const { actions } = getActionCosts();
    for (const action of actions) {
      expect(action.description.length).toBeGreaterThan(20);
      expect(action.source).toContain('credit-service');
    }
  });

  it('documents its sources', () => {
    const { sources } = getActionCosts();
    expect(sources.length).toBe(3);
    expect(sources.join(' ')).toContain('credit-costs.ts');
  });
});

// ── Balance delegation ──────────────────────────────────────────────

describe('getCreditBalance', () => {
  it('delegates to the real credit service and returns its result', async () => {
    const result = await getCreditBalance('user-1');
    expect(mockGetServiceBalance).toHaveBeenCalledWith('user-1');
    expect(result).toEqual({ total: 120, monthly: 100, rollover: 10, addons: 10, plan: 'pro' });
  });
});

// ── Consumption history ──────────────────────────────────────────────

describe('getConsumptionHistory', () => {
  it('is bounded: limit clamps to the maximum', async () => {
    await getConsumptionHistory({ userId: 'user-1', limit: 500 });
    expect(mockDbAny.creditsLedger.findMany.mock.calls[0][0].take).toBe(HISTORY_MAX_LIMIT + 1);
  });

  it('limit clamps to at least 1 and offset to at least 0', async () => {
    await getConsumptionHistory({ userId: 'user-1', limit: -5, offset: -10 });
    const call = mockDbAny.creditsLedger.findMany.mock.calls[0][0];
    expect(call.take).toBe(2); // 1 + 1 for the hasMore probe
    expect(call.skip).toBe(0);
  });

  it('uses the documented default limit of 25', async () => {
    await getConsumptionHistory({ userId: 'user-1' });
    expect(mockDbAny.creditsLedger.findMany.mock.calls[0][0].take).toBe(26);
    expect(mockDbAny.creditsLedger.findMany.mock.calls[0][0].skip).toBe(0);
  });

  it('queries the user-scoped ledger, newest first', async () => {
    await getConsumptionHistory({ userId: 'user-1', limit: 10, offset: 20 });
    const call = mockDbAny.creditsLedger.findMany.mock.calls[0][0];
    expect(call.where).toEqual({ userId: 'user-1' });
    expect(call.orderBy).toEqual({ createdAt: 'desc' });
    expect(call.skip).toBe(20);
  });

  it('hasMore is true when the probe row exists; entries are shaped with ISO timestamps', async () => {
    mockDbAny.creditsLedger.findMany.mockResolvedValue([
      {
        id: 'l1',
        action: 'lead_discovery',
        credits: -1,
        balance: 119,
        description: 'Lead discovery run',
        referenceId: 'lead-9',
        createdAt: new Date('2026-12-01T10:00:00Z'),
      },
      {
        id: 'l2',
        action: 'signup_reward',
        credits: 50,
        balance: 120,
        description: null,
        referenceId: null,
        createdAt: new Date('2026-11-01T10:00:00Z'),
      },
    ]);
    mockDbAny.creditsLedger.count.mockResolvedValue(2);
    const result = await getConsumptionHistory({ userId: 'user-1', limit: 1 });
    expect(result.hasMore).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].createdAt).toBe('2026-12-01T10:00:00.000Z');
    expect(result.total).toBe(2);
  });

  it('states honestly that the ledger is user-scoped (no org column)', async () => {
    const result = await getConsumptionHistory({ userId: 'user-1', orgId: 'org-1' });
    expect(result.scopeNote).toContain('no orgId column');
  });

  it('empty history returns an empty list without errors', async () => {
    const result = await getConsumptionHistory({ userId: 'user-1' });
    expect(result.entries).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.total).toBe(0);
  });
});

// ── Rejection explainer ──────────────────────────────────────────────

describe('explainRejection', () => {
  it('unknown action → UNKNOWN_ACTION listing the known actions', async () => {
    const result = await explainRejection({ action: 'teleport', userId: 'user-1' });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('UNKNOWN_ACTION');
    expect(result.reason).toContain('lead_discovery');
    expect(result.whatWouldFix.length).toBeGreaterThan(0);
  });

  it('plan-gated: free plan + deep_analysis → FEATURE_REQUIRED with required plan', async () => {
    mockResolveUserPlan.mockResolvedValue({ plan: 'free', source: 'db' });
    const result = await explainRejection({ action: 'deep_analysis', userId: 'user-1' });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('FEATURE_REQUIRED');
    expect(result.feature).toBe('deep_analysis');
    expect(result.requiredPlan).toBe('pro');
    expect(result.reason).toContain('not available on the free plan');
    expect(result.whatWouldFix.join(' ')).toContain('pro plan');
  });

  it('insufficient credits: plan ok but balance short → INSUFFICIENT_CREDITS with numbers', async () => {
    mockResolveUserPlan.mockResolvedValue({ plan: 'pro', source: 'db' });
    mockSufficiency.mockResolvedValue({ sufficient: false, balance: 2, shortfall: 3 });
    const result = await explainRejection({ action: 'deep_analysis', userId: 'user-1' });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('INSUFFICIENT_CREDITS');
    expect(result.requiredCredits).toBe(CREDIT_COSTS.deep_analysis);
    expect(result.currentBalance).toBe(2);
    expect(result.shortfall).toBe(3);
    expect(result.whatWouldFix.join(' ')).toContain('credit add-on');
  });

  it('allowed case → OK with cost and balance', async () => {
    const result = await explainRejection({ action: 'lead_discovery', userId: 'user-1' });
    expect(result.allowed).toBe(true);
    expect(result.code).toBe('OK');
    expect(result.requiredCredits).toBe(CREDIT_COSTS.lead_discovery);
    expect(result.currentBalance).toBe(120);
  });

  it('outreach_message maps onto the outreach_messages feature key', async () => {
    mockResolveUserPlan.mockResolvedValue({ plan: 'free', source: 'db' });
    mockSufficiency.mockResolvedValue({ sufficient: true, balance: 50, shortfall: 0 });
    const result = await explainRejection({ action: 'outreach_message', userId: 'user-1' });
    expect(result.allowed).toBe(true); // outreach_messages is enabled on free
    expect(result.feature).toBe('outreach_messages');
  });

  it('documents which existing checks it reuses', async () => {
    const result = await explainRejection({ action: 'data_export', userId: 'user-1' });
    expect(result.checksReused.join(' ')).toContain('checkCreditSufficiency');
    expect(result.checksReused.join(' ')).toContain('checkEntitlement');
  });
});

// ── Provider spend separation ────────────────────────────────────────

describe('getProviderSpendSeparation', () => {
  it('no AiCostRecord rows → cost is notAvailable, never estimated', async () => {
    mockDbAny.aiCostRecord.findMany.mockResolvedValue([]);
    const result = await getProviderSpendSeparation({ userId: 'user-1' });
    expect('notAvailable' in result.aiProviderCost).toBe(true);
    if ('notAvailable' in result.aiProviderCost) {
      expect(result.aiProviderCost.notAvailable).toBe(true);
      expect(result.aiProviderCost.reason).toContain('No AiCostRecord rows');
      expect(result.aiProviderCost.reason.toLowerCase()).toContain('estimated');
    }
  });

  it('recorded cost rows are summed and marked derived', async () => {
    mockDbAny.aiCostRecord.findMany.mockResolvedValue([
      { costUsd: 0.12 },
      { costUsd: 0.08 },
    ]);
    const result = await getProviderSpendSeparation({ userId: 'user-1' });
    expect('totalCostUsd' in result.aiProviderCost).toBe(true);
    if ('totalCostUsd' in result.aiProviderCost) {
      expect(result.aiProviderCost.totalCostUsd).toBeCloseTo(0.2, 6);
      expect(result.aiProviderCost.recordCount).toBe(2);
      expect(result.aiProviderCost.derived).toBe(true);
    }
  });

  it('product credits sum only negative ledger rows in the window', async () => {
    mockDbAny.creditsLedger.findMany.mockResolvedValue([
      { credits: -5 },
      { credits: -2 },
    ]);
    const result = await getProviderSpendSeparation({ userId: 'user-1' });
    expect(result.productActionCredits.totalCreditsConsumed).toBe(7);
    expect(result.productActionCredits.entryCount).toBe(2);
    const where = mockDbAny.creditsLedger.findMany.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.credits).toEqual({ lt: 0 });
    expect(where.createdAt).toHaveProperty('gte');
    expect(where.createdAt).toHaveProperty('lte');
  });

  it('provider usage sums tokens from AiUsageEvent telemetry', async () => {
    mockDbAny.aiUsageEvent.findMany.mockResolvedValue([
      { totalTokens: 1200 },
      { totalTokens: 300 },
    ]);
    const result = await getProviderSpendSeparation({ userId: 'user-1' });
    expect(result.aiProviderUsage.events).toBe(2);
    expect(result.aiProviderUsage.totalTokens).toBe(1500);
    expect(result.aiProviderUsage.derived).toBe(true);
  });

  it('explicit window is applied; invalid dates fall back to the last 30 days', async () => {
    await getProviderSpendSeparation({
      userId: 'user-1',
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-31T00:00:00Z',
    });
    let where = mockDbAny.aiUsageEvent.findMany.mock.calls[0][0].where;
    expect(new Date(where.createdAt.gte).toISOString()).toBe('2026-12-01T00:00:00.000Z');

    await getProviderSpendSeparation({
      userId: 'user-1',
      from: 'not-a-date',
      to: 'also-not-a-date',
    });
    where = mockDbAny.aiUsageEvent.findMany.mock.calls[1][0].where;
    const spanDays =
      (new Date(where.createdAt.lte).getTime() - new Date(where.createdAt.gte).getTime()) /
      (24 * 60 * 60 * 1000);
    expect(spanDays).toBeCloseTo(30, 0);
  });

  it('explains the separation in plain English', async () => {
    const result = await getProviderSpendSeparation({ userId: 'user-1' });
    expect(result.explanation).toContain('not currency');
    expect(result.explanation).toContain('separate dimension');
    expect(result.window.from).toBeTruthy();
    expect(result.window.to).toBeTruthy();
  });
});
