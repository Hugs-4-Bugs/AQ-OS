// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Cost Tracking Service (HONESTY REWRITE)
// Phase 8 origin; rewritten for Mandate 5.4 usage accounting.
//
// CRITICAL HONESTY RULE (binding):
//   NEVER estimate cost and display/persist it as measured. AI providers
//   used by this platform (z-ai gateway, OpenAI-compatible endpoints,
//   Gemini, DeepSeek) do NOT report a per-request USD cost in their
//   completion responses. Therefore:
//     - AiCostRecord rows are written ONLY when a provider-reported USD
//       cost exists (providerReportedCostUsd). Today no adapter reports
//       one, so no rows are fabricated.
//     - Spend views report `available: false` + totalCost: null when no
//       measured data exists — never a guessed dollar figure.
//     - Planning estimates are available via estimateCostForPlanning()
//       and are ALWAYS labeled `estimate: true`; they are never
//       persisted and never surfaced through the measured-cost views.
//     - Budget ALERTS are based on counted provider CALLS (see
//       src/lib/ai/budget-enforcement.ts — the managed inference
//       budget), never on invented USD pricing tables.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { getManagedAIBudgetStatus } from '@/lib/ai/budget-enforcement';

// ===== TYPES =====

export interface TokenUsageRecord {
  userId: string;
  feature: AIFeature;
  model: AIModel;
  inputTokens: number;
  outputTokens: number;
  requestId: string;
  metadata?: Record<string, unknown>;
  /**
   * USD cost ONLY when the provider actually reported it for this
   * request. Absent for every current adapter — omitting it (or passing
   * null) records NO cost row rather than a fabricated one.
   */
  providerReportedCostUsd?: number | null;
}

export type AIFeature = 'discovery' | 'enrichment' | 'chat' | 'sales_coach' | 'proposal' | 'competitor' | 'vector_search' | 'rag';

export type AIModel = 'auto' | 'gpt-4' | 'gpt-4-turbo' | 'gpt-3.5-turbo' | 'claude-3' | 'unknown';

/** A cost figure with an explicit measurement basis. */
export interface MeasuredCost {
  /** false ⇒ USD cost was NOT measured; totalCost must be read as unavailable. */
  available: boolean;
  /** null when unavailable. Never a substituted estimate. */
  totalCost: number | null;
  currency: 'USD' | null;
  basis: 'provider-reported' | 'unavailable';
}

export interface RecordTokenUsageResult {
  recorded: boolean;
  cost: MeasuredCost;
  /** Present when a measured cost was recorded and an alert applies. */
  alert?: BudgetAlert;
}

export interface UserSpending {
  userId: string;
  /** No provider reports USD cost today — spend views must say so. */
  costMeasurementAvailable: boolean;
  today: MeasuredCost;
  thisWeek: MeasuredCost;
  thisMonth: MeasuredCost;
  totalTokensToday: number;
  totalTokensThisMonth: number;
}

export interface BudgetAlert {
  level: 'warning' | 'critical' | 'none';
  percentage: number;
  /** Ceiling in the budget's own unit (counted provider calls). */
  budgetLimit: number | null;
  currentSpend: number;
  /** Unit of budgetLimit/currentSpend — a request count, NOT USD. */
  unit: 'managed-ai-requests';
  message: string;
  /** false when no managed budget is configured (nothing to alert on). */
  budgetConfigured: boolean;
}

export interface CostBreakdownItem {
  feature: string;
  /** null unless measured (provider-reported). */
  cost: number | null;
  tokens: number;
  requestCount: number;
  percentage: number;
}

export interface CostBreakdown {
  /** false ⇒ no measured USD costs exist; items carry cost: null. */
  costMeasurementAvailable: boolean;
  totalCost: number | null;
  totalTokens: number;
  totalRequests: number;
  byFeature: CostBreakdownItem[];
  byModel: CostBreakdownItem[];
  period: { start: Date; end: Date };
}

// ===== LEGACY PRICING TABLE (PLANNING ESTIMATES ONLY) ================
//
// These numbers are NOT measurements. They exist solely for
// estimateCostForPlanning() and are always returned with
// `estimate: true`. They must never be written to AiCostRecord or
// surfaced through the measured-cost views above.

const PLANNING_PRICING_USD_PER_1K: Record<AIModel, { input: number; output: number }> = {
  'auto': { input: 0.002, output: 0.006 },
  'gpt-4': { input: 0.03, output: 0.06 },
  'gpt-4-turbo': { input: 0.01, output: 0.03 },
  'gpt-3.5-turbo': { input: 0.0005, output: 0.0015 },
  'claude-3': { input: 0.003, output: 0.015 },
  'unknown': { input: 0.002, output: 0.006 },
};

export interface CostEstimate {
  estimate: true;
  inputCost: number;
  outputCost: number;
  totalCost: number;
  currency: 'USD';
  note: string;
}

/**
 * PLANNING ESTIMATE — explicitly labeled, never persisted, never
 * displayed as a measured cost. Actual per-request USD cost is not
 * reported by the platform's AI providers.
 */
export function estimateCostForPlanning(
  model: AIModel,
  inputTokens: number,
  outputTokens: number
): CostEstimate {
  const pricing = PLANNING_PRICING_USD_PER_1K[model] || PLANNING_PRICING_USD_PER_1K['auto'];
  const inputCost = (inputTokens / 1000) * pricing.input;
  const outputCost = (outputTokens / 1000) * pricing.output;
  return {
    estimate: true,
    inputCost: Math.round(inputCost * 10000) / 10000,
    outputCost: Math.round(outputCost * 10000) / 10000,
    totalCost: Math.round((inputCost + outputCost) * 10000) / 10000,
    currency: 'USD',
    note: 'Planning estimate only — providers do not report per-request USD cost; this is not a measured value.',
  };
}

const UNAVAILABLE: MeasuredCost = {
  available: false,
  totalCost: null,
  currency: null,
  basis: 'unavailable',
};

// ===== CORE FUNCTIONS =====

/**
 * Record token usage for an AI request together with its cost — but
 * ONLY the cost the provider actually reported. Without
 * providerReportedCostUsd no AiCostRecord row is created: an
 * unavailable cost stays unavailable instead of being invented.
 */
export async function recordTokenUsage(record: TokenUsageRecord): Promise<RecordTokenUsageResult> {
  const reported = typeof record.providerReportedCostUsd === 'number'
    ? Math.max(0, record.providerReportedCostUsd)
    : null;

  if (reported == null) {
    // Honest path: nothing was measured. Token attribution itself lives
    // in the AiUsageEvent ledger written by the execution boundary.
    return { recorded: false, cost: { ...UNAVAILABLE } };
  }

  try {
    await db.aiCostRecord.create({
      data: {
        userId: record.userId,
        feature: record.feature,
        model: record.model,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        costUsd: reported,
        requestId: record.requestId,
      },
    });
    const alert = await checkBudgetAlert(record.userId);
    return {
      recorded: true,
      cost: { available: true, totalCost: reported, currency: 'USD', basis: 'provider-reported' },
      alert: alert.level !== 'none' ? alert : undefined,
    };
  } catch (error) {
    console.error('[AICostTracker] Failed to record provider-reported token usage:', error);
    return { recorded: false, cost: { ...UNAVAILABLE } };
  }
}

function aggregateMeasured(records: Array<{ costUsd: number; inputTokens: number; outputTokens: number }>): MeasuredCost & { tokens: number } {
  if (records.length === 0) {
    return { ...UNAVAILABLE, tokens: 0 };
  }
  const totalCost = records.reduce((sum, r) => sum + r.costUsd, 0);
  return {
    available: true,
    totalCost: Math.round(totalCost * 10000) / 10000,
    currency: 'USD',
    basis: 'provider-reported',
    tokens: records.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0),
  };
}

/**
 * Get spending data for a user. Reports MEASURED (provider-reported)
 * costs only; when none exist every window reports unavailable rather
 * than a fabricated total.
 */
export async function getUserSpending(userId: string): Promise<UserSpending> {
  try {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [todayRecords, weekRecords, monthRecords] = await Promise.all([
      db.aiCostRecord.findMany({
        where: { userId, createdAt: { gte: todayStart } },
      }),
      db.aiCostRecord.findMany({
        where: { userId, createdAt: { gte: weekStart } },
      }),
      db.aiCostRecord.findMany({
        where: { userId, createdAt: { gte: monthStart } },
      }),
    ]);

    const todayAgg = aggregateMeasured(todayRecords);
    const weekAgg = aggregateMeasured(weekRecords);
    const monthAgg = aggregateMeasured(monthRecords);

    return {
      userId,
      costMeasurementAvailable: todayAgg.available || weekAgg.available || monthAgg.available,
      today: { available: todayAgg.available, totalCost: todayAgg.totalCost, currency: todayAgg.currency, basis: todayAgg.basis },
      thisWeek: { available: weekAgg.available, totalCost: weekAgg.totalCost, currency: weekAgg.currency, basis: weekAgg.basis },
      thisMonth: { available: monthAgg.available, totalCost: monthAgg.totalCost, currency: monthAgg.currency, basis: monthAgg.basis },
      totalTokensToday: todayAgg.tokens,
      totalTokensThisMonth: monthAgg.tokens,
    };
  } catch (error) {
    console.error('[AICostTracker] Failed to get user spending:', error);
    return {
      userId,
      costMeasurementAvailable: false,
      today: { ...UNAVAILABLE },
      thisWeek: { ...UNAVAILABLE },
      thisMonth: { ...UNAVAILABLE },
      totalTokensToday: 0,
      totalTokensThisMonth: 0,
    };
  }
}

/**
 * Budget alert based on the MANAGED-AI INFERENCE BUDGET (counted
 * provider calls — see budget-enforcement.ts). Warning at >=80% of a
 * configured ceiling, critical at exhaustion. When no budget is
 * configured the alert honestly reports budgetConfigured: false
 * instead of comparing against an invented dollar default.
 */
export async function checkBudgetAlert(userId: string): Promise<BudgetAlert> {
  try {
    const status = await getManagedAIBudgetStatus({ userId });

    if (status.monthlyLimit == null) {
      return {
        level: 'none',
        percentage: 0,
        budgetLimit: null,
        currentSpend: status.usedThisMonth,
        unit: 'managed-ai-requests',
        message: status.optedIn
          ? 'Managed AI inference has no monthly ceiling configured (unlimited).'
          : 'No managed AI inference budget is configured.',
        budgetConfigured: status.optedIn,
      };
    }

    const percentage = Math.round((status.usedThisMonth / status.monthlyLimit) * 100);
    if (percentage >= 100) {
      return {
        level: 'critical',
        percentage,
        budgetLimit: status.monthlyLimit,
        currentSpend: status.usedThisMonth,
        unit: 'managed-ai-requests',
        message: `Managed AI inference budget exhausted (${status.usedThisMonth}/${status.monthlyLimit} calls this month).`,
        budgetConfigured: true,
      };
    }
    if (percentage >= 80) {
      return {
        level: 'warning',
        percentage,
        budgetLimit: status.monthlyLimit,
        currentSpend: status.usedThisMonth,
        unit: 'managed-ai-requests',
        message: `Managed AI inference budget at ${percentage}% (${status.usedThisMonth}/${status.monthlyLimit} calls this month).`,
        budgetConfigured: true,
      };
    }
    return {
      level: 'none',
      percentage,
      budgetLimit: status.monthlyLimit,
      currentSpend: status.usedThisMonth,
      unit: 'managed-ai-requests',
      message: '',
      budgetConfigured: true,
    };
  } catch (error) {
    console.error('[AICostTracker] Failed to check budget alert:', error);
    return {
      level: 'none',
      percentage: 0,
      budgetLimit: null,
      currentSpend: 0,
      unit: 'managed-ai-requests',
      message: '',
      budgetConfigured: false,
    };
  }
}

/**
 * Cost breakdown by feature and model for a period — measured
 * (provider-reported) costs only. Items carry cost: null when no
 * measured cost exists.
 */
export async function getCostBreakdown(
  userId: string,
  periodStart?: Date,
  periodEnd?: Date
): Promise<CostBreakdown> {
  try {
    const now = new Date();
    const start = periodStart || new Date(now.getFullYear(), now.getMonth(), 1);
    const end = periodEnd || now;

    const records = await db.aiCostRecord.findMany({
      where: {
        userId,
        createdAt: { gte: start, lte: end },
      },
    });

    const measuredAvailable = records.length > 0;
    const totalCost = records.reduce((sum, r) => sum + r.costUsd, 0);
    const totalTokens = records.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0);

    const group = (keyOf: (r: (typeof records)[number]) => string): CostBreakdownItem[] => {
      const map = new Map<string, { cost: number; tokens: number; count: number }>();
      for (const r of records) {
        const key = keyOf(r);
        const existing = map.get(key) || { cost: 0, tokens: 0, count: 0 };
        existing.cost += r.costUsd;
        existing.tokens += r.inputTokens + r.outputTokens;
        existing.count++;
        map.set(key, existing);
      }
      return Array.from(map.entries())
        .map(([key, data]) => ({
          feature: key,
          cost: measuredAvailable ? Math.round(data.cost * 10000) / 10000 : null,
          tokens: data.tokens,
          requestCount: data.count,
          percentage: measuredAvailable && totalCost > 0 ? Math.round((data.cost / totalCost) * 100) : 0,
        }))
        .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0));
    };

    return {
      costMeasurementAvailable: measuredAvailable,
      totalCost: measuredAvailable ? Math.round(totalCost * 10000) / 10000 : null,
      totalTokens,
      totalRequests: records.length,
      byFeature: group((r) => r.feature),
      byModel: group((r) => r.model),
      period: { start, end },
    };
  } catch (error) {
    console.error('[AICostTracker] Failed to get cost breakdown:', error);
    return {
      costMeasurementAvailable: false,
      totalCost: null,
      totalTokens: 0,
      totalRequests: 0,
      byFeature: [],
      byModel: [],
      period: { start: periodStart || new Date(), end: periodEnd || new Date() },
    };
  }
}
