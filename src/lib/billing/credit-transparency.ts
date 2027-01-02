// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Credit Transparency (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Everything a user needs to understand action costs, remaining
// allowance, consumption history, rejection reasons, and the
// separation between product-action credits and AI provider spend.
//
// HARD RULES honored by every function:
//   - All prices/limits come from the existing approved constants and
//     services (credit-service.ts, credit-costs.ts, entitlement-service).
//   - explainRejection EXPLAINS the existing gates (it reuses their
//     exact check functions) — it never bypasses or replaces them.
//   - Missing data is reported as notAvailable with a reason; nothing
//     is silently estimated. Aggregated values are marked derived.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  CREDIT_COSTS,
  getCreditBalance as serviceGetCreditBalance,
  checkCreditSufficiency,
  type CreditAction,
  type CreditBalanceResult,
} from '@/lib/credit-service';
import { CREDIT_COSTS as DISPLAY_CREDIT_COSTS, ACTION_LABELS } from '@/lib/credit-costs';
import {
  checkEntitlement,
  getUpgradeRequiredPlan,
  resolveUserPlan,
  type FeatureKey,
  type PlanType,
} from '@/lib/entitlement-service';

// ── Action cost transparency ────────────────────────────────────────

/** Authored plain-English descriptions (contain no numeric values). */
const ACTION_DESCRIPTIONS: Record<CreditAction, string> = {
  lead_discovery:
    'Run discovery for a niche and location; each run that saves leads consumes this action.',
  deep_analysis:
    'Analyze a single lead end to end: website quality, digital maturity, weaknesses and scores.',
  outreach_message:
    'Generate a personalized outreach message for a lead from its research.',
  outreach_sequence:
    'Generate a full multi-step outreach sequence (first touch plus follow-ups) for a lead.',
  sales_coaching:
    'Get AI coaching on an active deal or conversation: framing, next step and objections.',
  proposal_generation:
    'Generate a project proposal for a lead from its opportunity report.',
  competitor_analysis:
    'Analyze a lead\'s competitors: positioning, gaps and differentiation angles.',
  data_export: 'Export your lead or pipeline data as a PDF report.',
};

export interface ActionCostEntry {
  action: CreditAction;
  label: string;
  /** Enforced cost — the value the billing gates charge (credit-service). */
  credits: number;
  description: string;
  source: string;
  /**
   * Cost shown by the client-side display constant (credit-costs.ts).
   * Surfaced side by side so any divergence between the enforced and
   * displayed constant is VISIBLE, never hidden.
   */
  displayCost: number;
  displayCostDiverges: boolean;
}

const ENFORCED_COST_SOURCE =
  'src/lib/credit-service.ts CREDIT_COSTS (enforced by plan-gates withCredits / withBillingGate)';
const DISPLAY_COST_SOURCE = 'src/lib/credit-costs.ts CREDIT_COSTS (client display constant)';

/**
 * Every credit action with its enforced price, its display price and
 * a plain-English description. Both constants are imported — zero
 * hardcoded numbers.
 */
export function getActionCosts(): { actions: ActionCostEntry[]; sources: string[] } {
  const actions = (Object.keys(CREDIT_COSTS) as CreditAction[]).map((action) => {
    const enforced = CREDIT_COSTS[action];
    const display = DISPLAY_CREDIT_COSTS[action];
    return {
      action,
      label: ACTION_LABELS[action] ?? action,
      credits: enforced,
      description: ACTION_DESCRIPTIONS[action] ?? 'Product action.',
      source: ENFORCED_COST_SOURCE,
      displayCost: display,
      displayCostDiverges: display !== enforced,
    };
  });
  return {
    actions,
    sources: [ENFORCED_COST_SOURCE, DISPLAY_COST_SOURCE, 'src/lib/credit-costs.ts ACTION_LABELS'],
  };
}

// ── Balance + consumption history ───────────────────────────────────

export { type CreditBalanceResult };

/** Current credit balance with breakdown — delegated to the real credit service. */
export async function getCreditBalance(userId: string): Promise<CreditBalanceResult> {
  return serviceGetCreditBalance(userId);
}

export interface ConsumptionHistoryEntry {
  id: string;
  action: string;
  credits: number;
  balance: number;
  description: string | null;
  referenceId: string | null;
  createdAt: string;
}

export interface ConsumptionHistory {
  entries: ConsumptionHistoryEntry[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  /** The credits ledger is per-user (no org column) — stated honestly. */
  scopeNote: string;
}

export const HISTORY_MAX_LIMIT = 100;
export const HISTORY_DEFAULT_LIMIT = 25;

/**
 * Consumption history from the real CreditsLedger. Bounded: limit is
 * clamped to [1, 100], offset to [0, ∞). NOTE: CreditsLedger rows are
 * user-scoped only — an orgId narrows nothing because the ledger has
 * no org column; the scopeNote says so instead of pretending.
 */
export async function getConsumptionHistory(params: {
  userId: string;
  orgId?: string | null;
  limit?: number;
  offset?: number;
}): Promise<ConsumptionHistory> {
  const limit = Math.min(
    HISTORY_MAX_LIMIT,
    Math.max(1, Math.floor(params.limit ?? HISTORY_DEFAULT_LIMIT))
  );
  const offset = Math.max(0, Math.floor(params.offset ?? 0));

  const where = { userId: params.userId };

  const [rows, total] = await Promise.all([
    db.creditsLedger.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      skip: offset,
      select: {
        id: true,
        action: true,
        credits: true,
        balance: true,
        description: true,
        referenceId: true,
        createdAt: true,
      },
    }),
    db.creditsLedger.count({ where }),
  ]);

  const hasMore = rows.length > limit;
  const entries = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
    id: row.id,
    action: row.action,
    credits: row.credits,
    balance: row.balance,
    description: row.description,
    referenceId: row.referenceId,
    createdAt: row.createdAt.toISOString(),
  }));

  return {
    entries,
    total,
    hasMore,
    limit,
    offset,
    scopeNote:
      'Consumption history is per-user: the CreditsLedger has a userId column but no orgId column, so organization context does not change this list.',
  };
}

// ── Rejection explainer ─────────────────────────────────────────────

/** Credit actions map 1:1 onto entitlement feature keys (named differently for two). */
const ACTION_TO_FEATURE: Record<CreditAction, FeatureKey> = {
  lead_discovery: 'lead_discovery',
  deep_analysis: 'deep_analysis',
  outreach_message: 'outreach_messages',
  outreach_sequence: 'outreach_sequences',
  sales_coaching: 'sales_coaching',
  proposal_generation: 'proposal_generation',
  competitor_analysis: 'competitor_analysis',
  data_export: 'data_export',
};

export interface RejectionExplanation {
  action: string;
  allowed: boolean;
  /** Human-readable reason (plain English). */
  reason: string;
  /** UNKNOWN_ACTION | FEATURE_REQUIRED | INSUFFICIENT_CREDITS | OK */
  code: 'UNKNOWN_ACTION' | 'FEATURE_REQUIRED' | 'INSUFFICIENT_CREDITS' | 'OK';
  plan?: PlanType;
  feature?: FeatureKey;
  requiredPlan?: PlanType;
  requiredCredits?: number;
  currentBalance?: number;
  shortfall?: number;
  whatWouldFix: string[];
  /** Which existing checks this explanation reuses (transparency about the explanation itself). */
  checksReused: string[];
}

/**
 * EXPLAIN (never bypass) the existing entitlement + credit checks for
 * an action: same plan resolution (resolveUserPlan), same feature gate
 * (checkEntitlement / getUpgradeRequiredPlan), same cost constant
 * (CREDIT_COSTS) and same sufficiency check (checkCreditSufficiency)
 * that withCredits / withBillingGate use.
 *
 * Note: platform admins bypass these gates in the real request path;
 * this explainer mirrors the ordinary-user path that the gates apply.
 */
export async function explainRejection(params: {
  action: string;
  userId: string;
}): Promise<RejectionExplanation> {
  const { action, userId } = params;
  const checksReused = [
    'entitlement-service.resolveUserPlan',
    'entitlement-service.checkEntitlement',
    'entitlement-service.getUpgradeRequiredPlan',
    'credit-service.CREDIT_COSTS',
    'credit-service.checkCreditSufficiency',
  ];

  if (!Object.prototype.hasOwnProperty.call(CREDIT_COSTS, action)) {
    return {
      action,
      allowed: false,
      reason: `Unknown action '${action}'. Known actions: ${Object.keys(CREDIT_COSTS).join(', ')}.`,
      code: 'UNKNOWN_ACTION',
      whatWouldFix: ['Choose one of the listed actions.'],
      checksReused: ['credit-service.CREDIT_COSTS'],
    };
  }

  const creditAction = action as CreditAction;
  const cost = CREDIT_COSTS[creditAction];
  const feature = ACTION_TO_FEATURE[creditAction];

  // Step 1 — plan/feature gate (mirrors withFeature / withBillingGate).
  const { plan } = await resolveUserPlan(userId);
  if (!checkEntitlement(plan, feature)) {
    const requiredPlan = getUpgradeRequiredPlan(plan, feature);
    const whatWouldFix = requiredPlan
      ? [
          `Upgrade to the ${requiredPlan} plan to unlock '${feature}'.`,
          'Upgrades go through explicit checkout — you are never charged automatically.',
        ]
      : [`'${feature}' is not enabled on any plan — contact support to confirm availability.`];
    return {
      action,
      allowed: false,
      reason: `The '${feature}' feature is not available on the ${plan} plan.`,
      code: 'FEATURE_REQUIRED',
      plan,
      feature,
      requiredPlan: requiredPlan ?? undefined,
      requiredCredits: cost,
      whatWouldFix,
      checksReused,
    };
  }

  // Step 2 — credit sufficiency (mirrors withCredits).
  const sufficiency = await checkCreditSufficiency(userId, cost);
  if (!sufficiency.sufficient) {
    return {
      action,
      allowed: false,
      reason: `Insufficient credits: '${action}' costs ${cost} credit(s) and you have ${sufficiency.balance}.`,
      code: 'INSUFFICIENT_CREDITS',
      plan,
      feature,
      requiredCredits: cost,
      currentBalance: sufficiency.balance,
      shortfall: sufficiency.shortfall,
      whatWouldFix: [
        'Purchase a credit add-on (a deliberate purchase — no automatic top-ups exist).',
        'Wait for your monthly plan allocation to reset if your plan provides one.',
      ],
      checksReused,
    };
  }

  return {
    action,
    allowed: true,
    reason: `'${action}' is allowed on the ${plan} plan and costs ${cost} credit(s); your balance is ${sufficiency.balance}.`,
    code: 'OK',
    plan,
    feature,
    requiredCredits: cost,
    currentBalance: sufficiency.balance,
    whatWouldFix: [],
    checksReused,
  };
}

// ── Product credits vs AI provider spend separation ────────────────

export interface ProviderSpendSeparation {
  window: { from: string; to: string };
  /** Credits consumed inside the product (CreditsLedger deductions). */
  productActionCredits: {
    totalCreditsConsumed: number;
    entryCount: number;
    source: string;
    derived: true;
  };
  /** Provider-side AI usage telemetry (AiUsageEvent). */
  aiProviderUsage: {
    events: number;
    totalTokens: number;
    source: string;
    derived: true;
  };
  /** Recorded provider-side cost (AiCostRecord.costUsd sums). */
  aiProviderCost:
    | { notAvailable: true; reason: string; source: string }
    | { totalCostUsd: number; recordCount: number; source: string; derived: true };
  explanation: string;
}

function defaultWindow(): { from: Date; to: Date } {
  const to = new Date();
  const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
  return { from, to };
}

function parseDate(value: Date | string | undefined): Date | null {
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value === 'string') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Honest separation of the two accounting dimensions:
 *
 *   product-action credits — the platform's internal meter, summed
 *     from real CreditsLedger deductions in the window;
 *   AI provider spend — underlying AI usage. Tokens/events come from
 *     AiUsageEvent telemetry. USD cost comes ONLY from recorded
 *     AiCostRecord rows; when no cost rows exist for the window the
 *     cost is reported notAvailable — never estimated.
 */
export async function getProviderSpendSeparation(params: {
  userId: string;
  from?: Date | string;
  to?: Date | string;
}): Promise<ProviderSpendSeparation> {
  const defaults = defaultWindow();
  const from = parseDate(params.from) ?? defaults.from;
  const to = parseDate(params.to) ?? defaults.to;
  const createdAt = { gte: from, lte: to };

  const [ledgerRows, usageRows, costRows] = await Promise.all([
    db.creditsLedger.findMany({
      where: { userId: params.userId, credits: { lt: 0 }, createdAt },
      select: { credits: true },
    }),
    db.aiUsageEvent.findMany({
      where: { userId: params.userId, createdAt },
      select: { totalTokens: true },
    }),
    db.aiCostRecord.findMany({
      where: { userId: params.userId, createdAt },
      select: { costUsd: true },
    }),
  ]);

  const totalCreditsConsumed = ledgerRows.reduce((sum, r) => sum + Math.abs(r.credits), 0);
  const totalTokens = usageRows.reduce((sum, r) => sum + (r.totalTokens ?? 0), 0);

  let aiProviderCost: ProviderSpendSeparation['aiProviderCost'];
  if (costRows.length === 0) {
    aiProviderCost = {
      notAvailable: true,
      reason:
        'No AiCostRecord rows exist for this user and window. Provider-side USD cost is not recorded, so no amount is shown — and none is estimated.',
      source: 'Prisma AiCostRecord',
    };
  } else {
    aiProviderCost = {
      totalCostUsd: costRows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
      recordCount: costRows.length,
      source: 'Prisma AiCostRecord.costUsd (summed from recorded rows)',
      derived: true,
    };
  }

  return {
    window: { from: from.toISOString(), to: to.toISOString() },
    productActionCredits: {
      totalCreditsConsumed,
      entryCount: ledgerRows.length,
      source: 'Prisma CreditsLedger (negative entries summed)',
      derived: true,
    },
    aiProviderUsage: {
      events: usageRows.length,
      totalTokens,
      source: 'Prisma AiUsageEvent (usage telemetry; records no prices by design)',
      derived: true,
    },
    aiProviderCost,
    explanation:
      'Product-action credits are the platform allowance meter: what you consumed inside the product. AI provider spend is a separate dimension tracking the underlying AI work behind AI-powered actions. Credits are not currency, and one cannot be converted into the other. Values marked derived are sums over recorded rows; anything not recorded is reported as not available rather than estimated.',
  };
}
