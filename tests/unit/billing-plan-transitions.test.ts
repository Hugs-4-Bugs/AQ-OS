// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Plan Transition Preview (NEW-10)
// ═══════════════════════════════════════════════════════════════════
// Covers: gain/loss/same diff correctness against the imported
// entitlement constants, unknown-plan rejection, the always-present
// no-automatic-charge statement, and the real upgrade/downgrade
// semantics mirrored from subscription-service.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import {
  NO_AUTO_CHARGE_STATEMENT,
  previewPlanTransition,
} from '@/lib/billing/plan-transitions';
import { ENTITLEMENTS, PLAN_CREDITS, type PlanType } from '@/lib/entitlement-service';
import { PLAN_IDS } from '@/lib/billing/plan-catalog';

describe('validation', () => {
  it('rejects an unknown fromPlan with the known plan list', () => {
    const result = previewPlanTransition({ fromPlan: 'enterprise', toPlan: 'pro' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('enterprise');
      expect(result.knownPlans).toEqual(PLAN_IDS);
    }
  });

  it('rejects an unknown toPlan', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'platinum' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('platinum');
      expect(result.knownPlans).toEqual(['free', 'starter', 'pro', 'elite']);
    }
  });

  it('accepts all valid plan ids', () => {
    for (const from of PLAN_IDS) {
      for (const to of PLAN_IDS) {
        expect(previewPlanTransition({ fromPlan: from, toPlan: to }).ok).toBe(true);
      }
    }
  });
});

describe('diff correctness', () => {
  it('free → pro is an upgrade that gains deep analysis', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'pro' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.direction).toBe('upgrade');
    const deep = result.changes.find((c) => c.feature === 'deep_analysis')!;
    expect(deep.deltaDirection).toBe('gain');
    expect(deep.fromValue).toEqual({ included: false, limit: 0 });
    expect(deep.toValue).toEqual({ included: true, limit: null });
  });

  it('pro → free is a downgrade that loses deep analysis', () => {
    const result = previewPlanTransition({ fromPlan: 'pro', toPlan: 'free' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.direction).toBe('downgrade');
    const deep = result.changes.find((c) => c.feature === 'deep_analysis')!;
    expect(deep.deltaDirection).toBe('loss');
  });

  it('limit changes in both directions are detected', () => {
    const up = previewPlanTransition({ fromPlan: 'free', toPlan: 'starter' });
    if (!up.ok) throw new Error('expected ok');
    expect(up.changes.find((c) => c.feature === 'lead_discovery')?.deltaDirection).toBe('gain');

    const down = previewPlanTransition({ fromPlan: 'starter', toPlan: 'free' });
    if (!down.ok) throw new Error('expected ok');
    expect(down.changes.find((c) => c.feature === 'lead_discovery')?.deltaDirection).toBe('loss');
  });

  it('unlimited → limited is a loss; limited → unlimited is a gain', () => {
    const down = previewPlanTransition({ fromPlan: 'pro', toPlan: 'free' });
    if (!down.ok) throw new Error('expected ok');
    expect(down.changes.find((c) => c.feature === 'monthly_lead_limit')?.deltaDirection).toBe('loss');

    const up = previewPlanTransition({ fromPlan: 'free', toPlan: 'pro' });
    if (!up.ok) throw new Error('expected ok');
    expect(up.changes.find((c) => c.feature === 'monthly_lead_limit')?.deltaDirection).toBe('gain');
  });

  it('unchanged capabilities are marked same', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'starter' });
    if (!result.ok) throw new Error('expected ok');
    // outreach_messages: enabled, limit 50 on BOTH plans → same.
    const outreach = result.changes.find((c) => c.feature === 'outreach_messages')!;
    expect(outreach.deltaDirection).toBe('same');
    expect(outreach.fromValue).toEqual({ included: true, limit: 50 });
    expect(outreach.toValue).toEqual({ included: true, limit: 50 });
  });

  it('monthly credits diff uses the enforcement constant', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'elite' });
    if (!result.ok) throw new Error('expected ok');
    const credits = result.changes.find((c) => c.feature === 'monthly_credits')!;
    expect(credits.fromValue).toEqual({ value: PLAN_CREDITS.free });
    expect(credits.toValue).toEqual({ value: PLAN_CREDITS.elite });
    expect(credits.deltaDirection).toBe('gain');
  });

  it('team seats diff is included', () => {
    const result = previewPlanTransition({ fromPlan: 'starter', toPlan: 'elite' });
    if (!result.ok) throw new Error('expected ok');
    const seats = result.changes.find((c) => c.feature === 'team_seats')!;
    expect(seats.fromValue).toEqual({ value: 1 });
    expect(seats.toValue).toEqual({ value: 10 });
    expect(seats.deltaDirection).toBe('gain');
  });

  it('every feature from the entitlement config appears in the diff', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'elite' });
    if (!result.ok) throw new Error('expected ok');
    const featureKeys = new Set(Object.keys(ENTITLEMENTS.free));
    for (const key of featureKeys) {
      expect(result.changes.find((c) => c.feature === key)).toBeDefined();
    }
    // plus the three synthesized rows
    expect(result.changes.find((c) => c.feature === 'monthly_credits')).toBeDefined();
    expect(result.changes.find((c) => c.feature === 'monthly_lead_limit')).toBeDefined();
    expect(result.changes.find((c) => c.feature === 'team_seats')).toBeDefined();
  });

  it('same plan → direction same and summary says so', () => {
    const result = previewPlanTransition({ fromPlan: 'pro', toPlan: 'pro' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.direction).toBe('same');
    expect(result.summary).toContain('same plan');
  });

  it('cells mirror the imported entitlement config exactly', () => {
    const pairs: Array<[PlanType, PlanType]> = [
      ['free', 'pro'],
      ['starter', 'elite'],
      ['pro', 'free'],
      ['elite', 'starter'],
    ];
    for (const [from, to] of pairs) {
      const result = previewPlanTransition({ fromPlan: from, toPlan: to });
      if (!result.ok) throw new Error('expected ok');
      for (const change of result.changes) {
        const fromCell = ENTITLEMENTS[from][change.feature as keyof typeof ENTITLEMENTS.free];
        if (!fromCell) continue;
        expect(change.fromValue).toEqual({ included: fromCell.enabled, limit: fromCell.limit });
      }
    }
  });
});

describe('no-automatic-charging guarantee', () => {
  it('the no-auto-charge statement is present for EVERY plan pair', () => {
    for (const from of PLAN_IDS) {
      for (const to of PLAN_IDS) {
        const result = previewPlanTransition({ fromPlan: from, toPlan: to });
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.creditsImpact.statement).toBe(NO_AUTO_CHARGE_STATEMENT);
          expect(result.creditsImpact.statement).toContain('do not automatically charge');
        }
      }
    }
  });

  it('upgrade semantics: explicit checkout, effective only after payment', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'starter' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.creditsImpact.upgradeSemantics).toContain('checkout');
    expect(result.creditsImpact.upgradeSemantics).toContain('after payment');
    expect(result.creditsImpact.upgradeSemantics).toContain('No charge happens');
  });

  it('downgrade semantics: scheduled, effective at end of the billing period', () => {
    const result = previewPlanTransition({ fromPlan: 'elite', toPlan: 'pro' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.creditsImpact.downgradeSemantics).toContain('end of the current billing period');
    expect(result.creditsImpact.downgradeSemantics).toContain('scheduledPlanChange');
  });

  it('data-preservation semantics are listed for downgrades', () => {
    const result = previewPlanTransition({ fromPlan: 'pro', toPlan: 'free' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.creditsImpact.dataPreservation.join(' ')).toContain('never deleted');
    expect(result.creditsImpact.dataPreservation.join(' ')).toContain('auto-paused');
  });

  it('the monthly-credits row explicitly references the no-auto-charge statement', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'starter' });
    if (!result.ok) throw new Error('expected ok');
    const credits = result.changes.find((c) => c.feature === 'monthly_credits')!;
    expect(credits.detail).toContain('does not charge or refund credits');
  });

  it('summary counts gains and losses consistently', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'elite' });
    if (!result.ok) throw new Error('expected ok');
    const gains = result.changes.filter((c) => c.deltaDirection === 'gain').length;
    const losses = result.changes.filter((c) => c.deltaDirection === 'loss').length;
    expect(result.summary).toContain(`${gains} improvement`);
    expect(result.summary).toContain(`${losses} reduction`);
  });

  it('sources cite the entitlement and subscription service modules', () => {
    const result = previewPlanTransition({ fromPlan: 'free', toPlan: 'pro' });
    if (!result.ok) throw new Error('expected ok');
    const modules = result.sources.map((s) => s.module).join(' ');
    expect(modules).toContain('entitlement-service');
    expect(modules).toContain('subscription-service');
  });
});
