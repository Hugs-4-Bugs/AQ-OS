// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Plan Catalog (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Accurate Free/Starter/Pro/Elite comparison built EXCLUSIVELY from
// existing approved constants. Every displayed value is imported and
// every import is recorded in `sources`. If an approved constant does
// not define a value for a plan, the value is null and the gap is
// listed in `notConfigured` with an honest reason — nothing here is
// invented, estimated or hardcoded.
//
// Value sources (verified at import time):
//   - src/lib/subscription-store.ts  → PLAN_DETAILS
//       (display names, prices, monthly credits, max leads)
//   - src/lib/entitlement-service.ts → ENTITLEMENTS, PLAN_CREDITS
//       (the enforcement config the plan gates actually consult)
//   - src/lib/api-key-service.ts     → PLAN_RATE_LIMITS_PER_HOUR,
//       PLAN_LEAD_LIMITS_PER_MONTH (API-key limits; no starter values)
// ═══════════════════════════════════════════════════════════════════

import {
  PLAN_DETAILS,
  type PlanType,
} from '@/lib/subscription-store';
import {
  ENTITLEMENTS,
  PLAN_CREDITS,
  type FeatureKey,
} from '@/lib/entitlement-service';
import {
  PLAN_RATE_LIMITS_PER_HOUR,
  PLAN_LEAD_LIMITS_PER_MONTH,
} from '@/lib/api-key-service';

export type PlanId = PlanType;

/** The canonical plan order (matches the entitlement hierarchy). */
export const PLAN_IDS: PlanId[] = ['free', 'starter', 'pro', 'elite'];

export type FeatureClass = 'core' | 'premium' | 'add-on';

/**
 * Presentation-layer labels and classification for entitlement keys.
 * Classification rule (documented, value-free):
 *   core     — capabilities available on every plan (possibly limited)
 *   premium  — capabilities unlocked only on higher tiers
 *   add-on   — enterprise-style extras (white-label, custom integrations)
 */
const FEATURE_PRESENTATION: Record<FeatureKey, { label: string; coreOrPremium: FeatureClass }> = {
  lead_discovery: { label: 'Lead discovery', coreOrPremium: 'core' },
  deep_analysis: { label: 'Deep lead analysis', coreOrPremium: 'premium' },
  outreach_messages: { label: 'Outreach messages', coreOrPremium: 'core' },
  outreach_sequences: { label: 'Outreach sequences', coreOrPremium: 'premium' },
  sales_coaching: { label: 'Sales coaching', coreOrPremium: 'premium' },
  proposal_generation: { label: 'Proposal generation', coreOrPremium: 'premium' },
  competitor_analysis: { label: 'Competitor analysis', coreOrPremium: 'premium' },
  data_export: { label: 'Data export', coreOrPremium: 'premium' },
  gmail_integration: { label: 'Gmail integration', coreOrPremium: 'premium' },
  whatsapp_integration: { label: 'WhatsApp integration', coreOrPremium: 'premium' },
  telegram_access: { label: 'Telegram access', coreOrPremium: 'premium' },
  workflow_access: { label: 'Workflows', coreOrPremium: 'premium' },
  autopilot_access: { label: 'Autopilot', coreOrPremium: 'premium' },
  api_access: { label: 'API access', coreOrPremium: 'premium' },
  chatbot_access: { label: 'Chatbot', coreOrPremium: 'premium' },
  team_members: { label: 'Team members', coreOrPremium: 'core' },
  white_label: { label: 'White-label reports', coreOrPremium: 'add-on' },
  custom_integrations: { label: 'Custom integrations', coreOrPremium: 'add-on' },
  business_profiles: { label: 'Active business profiles', coreOrPremium: 'core' },
};

const ENTITLEMENTS_SOURCE = 'src/lib/entitlement-service.ts ENTITLEMENTS';
const PLAN_CREDITS_SOURCE = 'src/lib/entitlement-service.ts PLAN_CREDITS';
const PLAN_DETAILS_SOURCE = 'src/lib/subscription-store.ts PLAN_DETAILS';
const API_KEY_SERVICE_SOURCE = 'src/lib/api-key-service.ts';

export interface PlanFeatureCell {
  key: FeatureKey;
  label: string;
  included: boolean;
  coreOrPremium: FeatureClass;
  /** null = unlimited; 0 = not included. */
  limit: number | null;
  source: string;
}

export interface PlanPrice {
  monthlyInr: number;
  monthlyUsd: number;
  yearlyInr: number;
  yearlyUsd: number;
}

export interface PlanCatalogEntry {
  planId: PlanId;
  name: string;
  price: PlanPrice | null;
  priceNotConfiguredReason?: string;
  /** Monthly lead allowance from the enforcement config (null = unlimited). */
  monthlyLeadLimit: number | null;
  monthlyLeadLimitSource: string;
  /** Monthly credit allocation from the enforcement config. */
  monthlyCredits: number;
  monthlyCreditsSource: string;
  /** Display constant credits (subscription-store) — shown alongside when consistent. */
  displayMonthlyCredits: number;
  /** API-key hourly rate limit (null when the approved constant has no value). */
  rateLimitPerHour: number | null;
  /** API-key monthly lead limit (null when the approved constant has no value). */
  apiLeadLimitPerMonth: number | null;
  features: PlanFeatureCell[];
  apiAccess: { included: boolean; source: string };
  teamSeats: { value: number | null; source: string };
  integrations: {
    gmail: boolean;
    whatsapp: boolean;
    telegram: boolean;
    custom: boolean;
    source: string;
  };
}

export interface PlanComparison {
  plans: PlanCatalogEntry[];
  sources: Array<{ module: string; valuesUsed: string[] }>;
  notConfigured: string[];
}

function buildPlanEntry(planId: PlanId): PlanCatalogEntry {
  const details = PLAN_DETAILS[planId];
  const entitlements = ENTITLEMENTS[planId];
  const notConfigured: string[] = [];

  // Price — exclusively from PLAN_DETAILS (approved display config).
  const price: PlanPrice | null = details
    ? {
        monthlyInr: details.priceINR,
        monthlyUsd: details.priceUSD,
        yearlyInr: details.yearlyINR,
        yearlyUsd: details.yearlyUSD,
      }
    : null;
  if (!price) {
    notConfigured.push(
      `price for plan '${planId}' is not configured in PLAN_DETAILS — shown as null rather than invented`
    );
  }

  // Monthly lead limit — from the enforcement config.
  const leadEntitlement = entitlements.lead_discovery;
  const monthlyLeadLimit = leadEntitlement?.enabled ? leadEntitlement.limit : 0;

  // API-key limits — from api-key-service; starter has no entries.
  const rateLimitPerHour = PLAN_RATE_LIMITS_PER_HOUR[planId] ?? null;
  if (rateLimitPerHour === null) {
    notConfigured.push(
      `API rate limit per hour for plan '${planId}' is not defined in PLAN_RATE_LIMITS_PER_HOUR (api-key-service.ts) — shown as null rather than invented`
    );
  }
  const apiLeadLimitPerMonth = PLAN_LEAD_LIMITS_PER_MONTH[planId] ?? null;
  if (apiLeadLimitPerMonth === null) {
    notConfigured.push(
      `API-key lead limit per month for plan '${planId}' is not defined in PLAN_LEAD_LIMITS_PER_MONTH (api-key-service.ts) — shown as null rather than invented`
    );
  }

  const features: PlanFeatureCell[] = (Object.keys(entitlements) as FeatureKey[]).map((key) => {
    const cell = entitlements[key];
    const presentation = FEATURE_PRESENTATION[key];
    return {
      key,
      label: presentation?.label ?? key,
      included: cell.enabled,
      coreOrPremium: presentation?.coreOrPremium ?? 'premium',
      limit: cell.limit,
      source: ENTITLEMENTS_SOURCE,
    };
  });

  const credits = PLAN_CREDITS[planId];
  const displayCredits = details?.creditsMonthly ?? credits;

  return {
    planId,
    name: details?.name ?? planId,
    price,
    monthlyLeadLimit,
    monthlyLeadLimitSource: ENTITLEMENTS_SOURCE,
    monthlyCredits: credits,
    monthlyCreditsSource: PLAN_CREDITS_SOURCE,
    displayMonthlyCredits: displayCredits,
    rateLimitPerHour,
    apiLeadLimitPerMonth,
    features,
    apiAccess: {
      included: entitlements.api_access?.enabled ?? false,
      source: ENTITLEMENTS_SOURCE,
    },
    teamSeats: {
      value: entitlements.team_members?.enabled ? entitlements.team_members.limit : 0,
      source: ENTITLEMENTS_SOURCE,
    },
    integrations: {
      gmail: entitlements.gmail_integration?.enabled ?? false,
      whatsapp: entitlements.whatsapp_integration?.enabled ?? false,
      telegram: entitlements.telegram_access?.enabled ?? false,
      custom: entitlements.custom_integrations?.enabled ?? false,
      source: ENTITLEMENTS_SOURCE,
    },
    // Per-plan honest gaps are surfaced by the builder below.
    ...(notConfigured.length > 0 ? { notConfiguredLocal: notConfigured } : {}),
  } as PlanCatalogEntry;
}

/**
 * Build the full plan comparison. All plan/price/limit values come
 * from the imported approved constants; every gap is reported in
 * `notConfigured` with its reason.
 */
export function getPlanComparison(): PlanComparison {
  const notConfigured: string[] = [];

  const plans = PLAN_IDS.map((planId) => {
    const entry = buildPlanEntry(planId);
    const localGaps = (entry as PlanCatalogEntry & { notConfiguredLocal?: string[] })
      .notConfiguredLocal;
    if (localGaps) {
      notConfigured.push(...localGaps);
      delete (entry as PlanCatalogEntry & { notConfiguredLocal?: string[] }).notConfiguredLocal;
    }

    // Cross-check: enforcement credits vs display credits. If the two
    // approved constants ever diverge, say so instead of picking one
    // silently (the enforcement value is what the platform charges).
    if (entry.monthlyCredits !== entry.displayMonthlyCredits) {
      notConfigured.push(
        `monthly credits for plan '${planId}' differ between the enforcement constant PLAN_CREDITS (${entry.monthlyCredits}) and the display constant PLAN_DETAILS.creditsMonthly (${entry.displayMonthlyCredits}) — the enforcement value is displayed`
      );
    }
    return entry;
  });

  return {
    plans,
    sources: [
      {
        module: PLAN_DETAILS_SOURCE,
        valuesUsed: ['name', 'priceINR', 'priceUSD', 'yearlyINR', 'yearlyUSD', 'creditsMonthly'],
      },
      {
        module: ENTITLEMENTS_SOURCE,
        valuesUsed: [
          'feature matrix (enabled + limit per feature key)',
          'lead_discovery limit (monthly lead allowance)',
          'api_access',
          'team_members (team seats)',
          'gmail_integration / whatsapp_integration / telegram_access / custom_integrations',
        ],
      },
      {
        module: PLAN_CREDITS_SOURCE,
        valuesUsed: ['monthly credit allocations (free/starter/pro/elite)'],
      },
      {
        module: API_KEY_SERVICE_SOURCE,
        valuesUsed: ['PLAN_RATE_LIMITS_PER_HOUR', 'PLAN_LEAD_LIMITS_PER_MONTH'],
      },
    ],
    notConfigured,
  };
}

export interface FeatureMatrixRow {
  feature: FeatureKey;
  label: string;
  coreOrPremium: FeatureClass;
  cells: Record<PlanId, { included: boolean; limit: number | null }>;
  source: string;
}

/**
 * Plan × feature matrix (feature-major view of the same imported
 * data — no second source of truth).
 */
export function getPlanFeatureMatrix(): {
  rows: FeatureMatrixRow[];
  plans: PlanId[];
  sources: PlanComparison['sources'];
  notConfigured: string[];
} {
  const comparison = getPlanComparison();
  const byPlan = new Map(comparison.plans.map((p) => [p.planId, p]));

  const featureKeys = Object.keys(ENTITLEMENTS.free) as FeatureKey[];

  const rows: FeatureMatrixRow[] = featureKeys.map((feature) => {
    const cells = {} as Record<PlanId, { included: boolean; limit: number | null }>;
    for (const planId of PLAN_IDS) {
      const entry = byPlan.get(planId);
      const cell = entry?.features.find((f) => f.key === feature);
      cells[planId] = {
        included: cell?.included ?? false,
        limit: cell?.limit ?? 0,
      };
    }
    const presentation = FEATURE_PRESENTATION[feature];
    return {
      feature,
      label: presentation?.label ?? feature,
      coreOrPremium: presentation?.coreOrPremium ?? 'premium',
      cells,
      source: ENTITLEMENTS_SOURCE,
    };
  });

  return {
    rows,
    plans: PLAN_IDS,
    sources: comparison.sources,
    notConfigured: comparison.notConfigured,
  };
}
