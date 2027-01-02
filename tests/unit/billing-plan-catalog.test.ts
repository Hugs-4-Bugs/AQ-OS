// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Billing Plan Catalog (NEW-10)
// ═══════════════════════════════════════════════════════════════════
// Every displayed value must trace to an imported existing constant —
// the tests import the SAME source constants and assert equality, so
// any invented number fails.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { getPlanComparison, getPlanFeatureMatrix, PLAN_IDS } from '@/lib/billing/plan-catalog';
import { PLAN_DETAILS } from '@/lib/subscription-store';
import {
  ENTITLEMENTS,
  PLAN_CREDITS,
  type PlanType,
} from '@/lib/entitlement-service';
import {
  PLAN_RATE_LIMITS_PER_HOUR,
  PLAN_LEAD_LIMITS_PER_MONTH,
} from '@/lib/api-key-service';

describe('plan catalog structure', () => {
  it('covers exactly the four canonical plans in order', () => {
    expect(PLAN_IDS).toEqual(['free', 'starter', 'pro', 'elite']);
    const comparison = getPlanComparison();
    expect(comparison.plans.map((p) => p.planId)).toEqual(PLAN_IDS);
  });

  it('records where every value came from', () => {
    const comparison = getPlanComparison();
    expect(comparison.sources.length).toBeGreaterThanOrEqual(4);
    for (const source of comparison.sources) {
      expect(source.module.length).toBeGreaterThan(0);
      expect(source.valuesUsed.length).toBeGreaterThan(0);
    }
  });
});

describe('prices come exclusively from PLAN_DETAILS (no invented prices)', () => {
  it('every plan price equals the approved display constant', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      const approved = PLAN_DETAILS[plan.planId as PlanType];
      expect(approved).toBeDefined();
      expect(plan.price?.monthlyInr).toBe(approved.priceINR);
      expect(plan.price?.monthlyUsd).toBe(approved.priceUSD);
      expect(plan.price?.yearlyInr).toBe(approved.yearlyINR);
      expect(plan.price?.yearlyUsd).toBe(approved.yearlyUSD);
    }
  });

  it('free is 0, starter/pro/elite match the approved numbers', () => {
    const comparison = getPlanComparison();
    const byPlan = new Map(comparison.plans.map((p) => [p.planId, p]));
    expect(byPlan.get('free')?.price?.monthlyUsd).toBe(0);
    expect(byPlan.get('starter')?.price?.monthlyInr).toBe(399);
    expect(byPlan.get('pro')?.price?.monthlyUsd).toBe(19);
    expect(byPlan.get('elite')?.price?.monthlyInr).toBe(5199);
  });

  it('plan names come from the approved constant', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      expect(plan.name).toBe(PLAN_DETAILS[plan.planId as PlanType].name);
    }
  });
});

describe('allowances come from the approved constants', () => {
  it('monthly credits equal PLAN_CREDITS (enforcement config) for every plan', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      expect(plan.monthlyCredits).toBe(PLAN_CREDITS[plan.planId as PlanType]);
    }
    expect(comparison.plans.map((p) => p.monthlyCredits)).toEqual([50, 150, 750, 2000]);
  });

  it('monthly lead limits equal the entitlement config', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      const entitlement = ENTITLEMENTS[plan.planId as PlanType].lead_discovery;
      expect(plan.monthlyLeadLimit).toBe(entitlement.limit);
    }
    // Unlimited on pro/elite (null), capped on free/starter.
    expect(comparison.plans.map((p) => p.monthlyLeadLimit)).toEqual([10, 25, null, null]);
  });

  it('team seats equal the entitlement config', () => {
    const comparison = getPlanComparison();
    const seats = comparison.plans.map((p) => p.teamSeats.value);
    expect(seats).toEqual([1, 1, 3, 10]);
    for (const plan of comparison.plans) {
      expect(plan.teamSeats.value).toBe(
        ENTITLEMENTS[plan.planId as PlanType].team_members.limit
      );
    }
  });

  it('API access matches the entitlement config', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      expect(plan.apiAccess.included).toBe(
        ENTITLEMENTS[plan.planId as PlanType].api_access.enabled
      );
    }
    expect(comparison.plans.map((p) => p.apiAccess.included)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it('API rate limits equal PLAN_RATE_LIMITS_PER_HOUR where defined', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      expect(plan.rateLimitPerHour).toBe(PLAN_RATE_LIMITS_PER_HOUR[plan.planId] ?? null);
    }
    expect(comparison.plans.map((p) => p.rateLimitPerHour)).toEqual([50, null, 500, 2000]);
  });

  it('API-key lead limits equal PLAN_LEAD_LIMITS_PER_MONTH where defined', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      expect(plan.apiLeadLimitPerMonth).toBe(PLAN_LEAD_LIMITS_PER_MONTH[plan.planId] ?? null);
    }
    expect(comparison.plans.map((p) => p.apiLeadLimitPerMonth)).toEqual([50, null, 500, 2000]);
  });

  it('integrations mirror the entitlement config', () => {
    const comparison = getPlanComparison();
    const elite = comparison.plans.find((p) => p.planId === 'elite')!;
    expect(elite.integrations).toMatchObject({
      gmail: true,
      whatsapp: true,
      telegram: true,
      custom: true,
    });
    const pro = comparison.plans.find((p) => p.planId === 'pro')!;
    expect(pro.integrations).toMatchObject({ gmail: true, whatsapp: false, telegram: false });
  });
});

describe('notConfigured honesty', () => {
  it('starter has no approved API rate limit → null + honest reason', () => {
    const comparison = getPlanComparison();
    const starter = comparison.plans.find((p) => p.planId === 'starter')!;
    expect(starter.rateLimitPerHour).toBeNull();
    expect(
      comparison.notConfigured.some(
        (n) => n.includes('starter') && n.includes('PLAN_RATE_LIMITS_PER_HOUR')
      )
    ).toBe(true);
  });

  it('starter has no approved API-key lead limit → null + honest reason', () => {
    const comparison = getPlanComparison();
    expect(
      comparison.notConfigured.some(
        (n) => n.includes('starter') && n.includes('PLAN_LEAD_LIMITS_PER_MONTH')
      )
    ).toBe(true);
  });

  it('notConfigured entries say null is shown instead of an invention', () => {
    const comparison = getPlanComparison();
    expect(comparison.notConfigured.length).toBeGreaterThanOrEqual(2);
    for (const note of comparison.notConfigured) {
      expect(note).toContain('shown as null rather than invented');
    }
  });
});

describe('feature matrix cells', () => {
  it('every feature cell mirrors ENTITLEMENTS exactly', () => {
    const comparison = getPlanComparison();
    for (const plan of comparison.plans) {
      const approved = ENTITLEMENTS[plan.planId as PlanType];
      for (const cell of plan.features) {
        expect(cell.included).toBe(approved[cell.key].enabled);
        expect(cell.limit).toBe(approved[cell.key].limit);
      }
    }
  });

  it('each plan carries the full feature key set with its source', () => {
    const comparison = getPlanComparison();
    const featureCount = Object.keys(ENTITLEMENTS.free).length;
    for (const plan of comparison.plans) {
      expect(plan.features).toHaveLength(featureCount);
      for (const cell of plan.features) {
        expect(cell.source).toContain('entitlement-service');
      }
    }
  });

  it('core/premium/add-on classification is applied consistently', () => {
    const comparison = getPlanComparison();
    const free = comparison.plans.find((p) => p.planId === 'free')!;
    const cell = (key: string) => free.features.find((f) => f.key === key)!;

    expect(cell('lead_discovery').coreOrPremium).toBe('core');
    expect(cell('outreach_messages').coreOrPremium).toBe('core');
    expect(cell('deep_analysis').coreOrPremium).toBe('premium');
    expect(cell('autopilot_access').coreOrPremium).toBe('premium');
    expect(cell('white_label').coreOrPremium).toBe('add-on');
    expect(cell('custom_integrations').coreOrPremium).toBe('add-on');
  });

  it('specific gating facts hold: deep analysis pro+, autopilot pro/elite', () => {
    const comparison = getPlanComparison();
    const byPlan = (plan: string, key: string) =>
      comparison.plans.find((p) => p.planId === plan)!.features.find((f) => f.key === key)!
        .included;
    expect(byPlan('free', 'deep_analysis')).toBe(false);
    expect(byPlan('starter', 'deep_analysis')).toBe(false);
    expect(byPlan('pro', 'deep_analysis')).toBe(true);
    expect(byPlan('free', 'autopilot_access')).toBe(false);
    expect(byPlan('pro', 'autopilot_access')).toBe(true);
    expect(byPlan('elite', 'white_label')).toBe(true);
  });
});

describe('getPlanFeatureMatrix', () => {
  it('transposes the same data — one row per feature, one cell per plan', () => {
    const matrix = getPlanFeatureMatrix();
    expect(matrix.plans).toEqual(PLAN_IDS);
    expect(matrix.rows).toHaveLength(Object.keys(ENTITLEMENTS.free).length);
    for (const row of matrix.rows) {
      expect(Object.keys(row.cells)).toHaveLength(4);
    }
  });

  it('matrix cells equal the entitlement config', () => {
    const matrix = getPlanFeatureMatrix();
    const deep = matrix.rows.find((r) => r.feature === 'deep_analysis')!;
    expect(deep.cells.free.included).toBe(false);
    expect(deep.cells.starter.included).toBe(false);
    expect(deep.cells.pro.included).toBe(true);
    expect(deep.cells.elite.included).toBe(true);

    const teamSeats = matrix.rows.find((r) => r.feature === 'team_members')!;
    expect(teamSeats.cells.elite.limit).toBe(10);
  });

  it('carries the same sources and notConfigured notes', () => {
    const matrix = getPlanFeatureMatrix();
    expect(matrix.sources.length).toBeGreaterThanOrEqual(4);
    expect(matrix.notConfigured.length).toBeGreaterThanOrEqual(2);
  });
});
