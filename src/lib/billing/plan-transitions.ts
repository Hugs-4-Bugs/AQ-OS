// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Plan Transition Preview (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Preview of what changes when moving between plans. The diff is
// computed from the imported ENTITLEMENTS / PLAN_CREDITS constants,
// and the billing semantics mirror the REAL subscription service:
//
//   - Upgrades: upgradeSubscription() creates a payment order — the
//     plan change takes effect only after explicit checkout/payment
//     confirmation. Nothing is ever charged automatically.
//   - Downgrades: downgradeSubscription() sets scheduledPlanChange —
//     the downgrade takes effect at the END of the current billing
//     period (currentPeriodEnd), never immediately.
//   - Downgrades preserve data: over-limit business profiles and
//     autopilots are preserved (read-only / not fired), and workflows
//     are auto-paused on a scheduled downgrade to free.
//
// The preview NEVER implies automatic charging or refunding of
// credits — see creditsImpact.statement, which is always present.
// ═══════════════════════════════════════════════════════════════════

import {
  ENTITLEMENTS,
  PLAN_CREDITS,
  getPlanChangeDirection,
  type FeatureKey,
  type PlanType,
} from '@/lib/entitlement-service';
import { PLAN_IDS, type PlanId } from '@/lib/billing/plan-catalog';

export const NO_AUTO_CHARGE_STATEMENT =
  'Plan changes do not automatically charge or refund credits.';

export interface TransitionFeatureValue {
  included: boolean;
  /** null = unlimited; 0 = not included. */
  limit: number | null;
}

export interface PlanTransitionChange {
  /** Entitlement feature key, or one of: monthly_credits, monthly_lead_limit, team_seats. */
  feature: string;
  label: string;
  fromValue: TransitionFeatureValue | { value: number };
  toValue: TransitionFeatureValue | { value: number };
  deltaDirection: 'gain' | 'loss' | 'same';
  /** Human-readable sentence describing the change. */
  detail: string;
}

export interface PlanTransitionPreview {
  ok: true;
  fromPlan: PlanId;
  toPlan: PlanId;
  direction: 'upgrade' | 'downgrade' | 'same';
  changes: PlanTransitionChange[];
  summary: string;
  creditsImpact: {
    /** Always present — the preview never implies automatic charging. */
    statement: string;
    upgradeSemantics: string;
    downgradeSemantics: string;
    dataPreservation: string[];
    sources: string[];
  };
  sources: Array<{ module: string; valuesUsed: string[] }>;
}

export interface PlanTransitionError {
  ok: false;
  error: string;
  knownPlans: PlanId[];
}

const FEATURE_LABELS: Record<string, string> = {
  lead_discovery: 'Lead discovery',
  deep_analysis: 'Deep lead analysis',
  outreach_messages: 'Outreach messages',
  outreach_sequences: 'Outreach sequences',
  sales_coaching: 'Sales coaching',
  proposal_generation: 'Proposal generation',
  competitor_analysis: 'Competitor analysis',
  data_export: 'Data export',
  gmail_integration: 'Gmail integration',
  whatsapp_integration: 'WhatsApp integration',
  telegram_access: 'Telegram access',
  workflow_access: 'Workflows',
  autopilot_access: 'Autopilot',
  api_access: 'API access',
  chatbot_access: 'Chatbot',
  team_members: 'Team members',
  white_label: 'White-label reports',
  custom_integrations: 'Custom integrations',
  business_profiles: 'Active business profiles',
  monthly_credits: 'Monthly credit allocation',
  monthly_lead_limit: 'Monthly lead allowance',
  team_seats: 'Team seats',
};

function describeFeatureValue(value: TransitionFeatureValue): string {
  if (!value.included) return 'not included';
  if (value.limit === null) return 'unlimited';
  return String(value.limit);
}

function featureDelta(
  from: TransitionFeatureValue,
  to: TransitionFeatureValue
): 'gain' | 'loss' | 'same' {
  if (!from.included && to.included) return 'gain';
  if (from.included && !to.included) return 'loss';
  if (!from.included && !to.included) return 'same';
  // Both included — compare limits (null = unlimited).
  if (from.limit === null && to.limit === null) return 'same';
  if (from.limit !== null && to.limit === null) return 'gain';
  if (from.limit === null && to.limit !== null) return 'loss';
  if ((to.limit as number) > (from.limit as number)) return 'gain';
  if ((to.limit as number) < (from.limit as number)) return 'loss';
  return 'same';
}

function numericDelta(from: number, to: number): 'gain' | 'loss' | 'same' {
  if (to > from) return 'gain';
  if (to < from) return 'loss';
  return 'same';
}

/**
 * Preview a plan transition. Both plans must be known plan ids
 * (free/starter/pro/elite) — unknown ids return ok:false with the
 * list of valid plans. The returned preview only ever DESCRIBES the
 * diff and the existing billing semantics; it never performs (or
 * implies it can perform) the change.
 */
export function previewPlanTransition(params: {
  fromPlan: string;
  toPlan: string;
}): PlanTransitionPreview | PlanTransitionError {
  const { fromPlan, toPlan } = params;

  if (!PLAN_IDS.includes(fromPlan as PlanId)) {
    return {
      ok: false,
      error: `Unknown fromPlan '${fromPlan}'. Known plans: ${PLAN_IDS.join(', ')}.`,
      knownPlans: PLAN_IDS,
    };
  }
  if (!PLAN_IDS.includes(toPlan as PlanId)) {
    return {
      ok: false,
      error: `Unknown toPlan '${toPlan}'. Known plans: ${PLAN_IDS.join(', ')}.`,
      knownPlans: PLAN_IDS,
    };
  }

  const from = fromPlan as PlanType;
  const to = toPlan as PlanType;
  const fromEntitlements = ENTITLEMENTS[from];
  const toEntitlements = ENTITLEMENTS[to];
  const direction = getPlanChangeDirection(from, to);

  const changes: PlanTransitionChange[] = [];

  // Feature entitlement diff.
  const featureKeys = new Set<FeatureKey>([
    ...(Object.keys(fromEntitlements) as FeatureKey[]),
    ...(Object.keys(toEntitlements) as FeatureKey[]),
  ]);
  for (const feature of featureKeys) {
    const fromCell = fromEntitlements[feature];
    const toCell = toEntitlements[feature];
    if (!fromCell || !toCell) continue;

    const fromValue: TransitionFeatureValue = {
      included: fromCell.enabled,
      limit: fromCell.limit,
    };
    const toValue: TransitionFeatureValue = { included: toCell.enabled, limit: toCell.limit };
    const delta = featureDelta(fromValue, toValue);
    const label = FEATURE_LABELS[feature] ?? feature;

    changes.push({
      feature,
      label,
      fromValue,
      toValue,
      deltaDirection: delta,
      detail: `${label}: ${describeFeatureValue(fromValue)} → ${describeFeatureValue(toValue)} (${delta}).`,
    });
  }

  // Monthly credit allocation diff (PLAN_CREDITS — enforcement config).
  const fromCredits = PLAN_CREDITS[from];
  const toCredits = PLAN_CREDITS[to];
  changes.push({
    feature: 'monthly_credits',
    label: FEATURE_LABELS.monthly_credits,
    fromValue: { value: fromCredits },
    toValue: { value: toCredits },
    deltaDirection: numericDelta(fromCredits, toCredits),
    detail: `Monthly credit allocation: ${fromCredits} → ${toCredits} (${numericDelta(fromCredits, toCredits)}). The change does not charge or refund credits — see credits impact.`,
  });

  // Monthly lead allowance diff.
  const fromLeads = fromEntitlements.lead_discovery?.enabled
    ? fromEntitlements.lead_discovery.limit
    : 0;
  const toLeads = toEntitlements.lead_discovery?.enabled
    ? toEntitlements.lead_discovery.limit
    : 0;
  const leadDelta =
    fromLeads === null && toLeads === null
      ? 'same'
      : fromLeads !== null && toLeads === null
        ? 'gain'
        : fromLeads === null && toLeads !== null
          ? 'loss'
          : numericDelta(fromLeads as number, toLeads as number);
  changes.push({
    feature: 'monthly_lead_limit',
    label: FEATURE_LABELS.monthly_lead_limit,
    fromValue: { value: fromLeads ?? 'unlimited' as unknown as number },
    toValue: { value: toLeads ?? ('unlimited' as unknown as number) },
    deltaDirection: leadDelta as 'gain' | 'loss' | 'same',
    detail: `Monthly lead allowance: ${fromLeads === null ? 'unlimited' : fromLeads} → ${toLeads === null ? 'unlimited' : toLeads} (${leadDelta}).`,
  });

  // Team seats diff.
  const fromSeats = fromEntitlements.team_members?.enabled
    ? fromEntitlements.team_members.limit
    : 0;
  const toSeats = toEntitlements.team_members?.enabled
    ? toEntitlements.team_members.limit
    : 0;
  changes.push({
    feature: 'team_seats',
    label: FEATURE_LABELS.team_seats,
    fromValue: { value: fromSeats ?? 0 },
    toValue: { value: toSeats ?? 0 },
    deltaDirection: numericDelta(fromSeats ?? 0, toSeats ?? 0),
    detail: `Team seats: ${fromSeats ?? 0} → ${toSeats ?? 0} (${numericDelta(fromSeats ?? 0, toSeats ?? 0)}).`,
  });

  const gains = changes.filter((c) => c.deltaDirection === 'gain').length;
  const losses = changes.filter((c) => c.deltaDirection === 'loss').length;

  const summary =
    direction === 'same'
      ? 'These are the same plan — no changes.'
      : `${direction === 'upgrade' ? 'Upgrading' : 'Downgrading'} from ${from} to ${to}: ${gains} improvement(s), ${losses} reduction(s), out of ${changes.length} compared capabilities.`;

  return {
    ok: true,
    fromPlan: from,
    toPlan: to,
    direction,
    changes,
    summary,
    creditsImpact: {
      statement: NO_AUTO_CHARGE_STATEMENT,
      upgradeSemantics:
        'Upgrades require explicit checkout: upgradeSubscription creates a payment order and the plan changes only after payment is confirmed. No charge happens by previewing, requesting or scheduling an upgrade.',
      downgradeSemantics:
        'Downgrades are scheduled for the end of the current billing period (scheduledPlanChange, effective at currentPeriodEnd) — your current plan stays active until then.',
      dataPreservation: [
        'Over-limit business profiles are preserved read-only on downgrade (never deleted).',
        'Over-limit autopilots are preserved but not fired on downgrade.',
        'Workflows are auto-paused on a scheduled downgrade to the free plan.',
      ],
      sources: [
        'src/lib/subscription-service.ts upgradeSubscription / downgradeSubscription',
        'src/lib/entitlement-service.ts ENTITLEMENTS comments (downgrade preservation semantics)',
      ],
    },
    sources: [
      {
        module: 'src/lib/entitlement-service.ts ENTITLEMENTS + PLAN_CREDITS',
        valuesUsed: ['feature enabled/limit diff', 'monthly credit allocations', 'team seats'],
      },
      {
        module: 'src/lib/subscription-service.ts',
        valuesUsed: ['upgrade (payment order, effective after payment)', 'downgrade (scheduledPlanChange, effective at period end)', 'workflow auto-pause on downgrade to free'],
      },
    ],
  };
}
