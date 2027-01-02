// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Metric Catalog integrity (NEW-06)
// Covers: unique ids, complete definitions, correct observed/derived
// flags, source models actually existing in prisma/schema.prisma,
// required metric ids present, honest unavailable entries.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  METRIC_CATALOG,
  getMetricDefinition,
  AVAILABLE_METRIC_IDS,
  ALL_METRIC_IDS,
  METRIC_CATEGORIES,
  SCORE_DISTRIBUTION_BUCKETS,
  DEAL_WON_STATUSES,
  DEAL_LOST_STATUSES,
  EMAIL_SENT_STATUSES,
  OUTREACH_SEND_PIPELINE_STATUSES,
  type MetricDefinition,
} from '@/lib/analytics/metrics/metric-catalog';

const SCHEMA = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf-8');
const schemaModels = new Set(
  Array.from(SCHEMA.matchAll(/^model (\w+) \{/gm)).map((match) => match[1])
);

describe('metric catalog integrity (NEW-06)', () => {
  it('has a non-empty catalog', () => {
    expect(METRIC_CATALOG.length).toBeGreaterThanOrEqual(30);
  });

  it('has unique metric ids', () => {
    const ids = METRIC_CATALOG.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every entry has id/label/description/category/formula/sources/dedupKey/observed/unit/filters', () => {
    for (const metric of METRIC_CATALOG) {
      expect(metric.id, `${metric.id}: id`).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(metric.label.length, `${metric.id}: label`).toBeGreaterThan(0);
      expect(metric.description.length, `${metric.id}: description`).toBeGreaterThan(0);
      expect(METRIC_CATEGORIES).toContain(metric.category);
      expect(metric.formula.length, `${metric.id}: formula`).toBeGreaterThan(10);
      expect(Array.isArray(metric.sources), `${metric.id}: sources array`).toBe(true);
      expect(metric.dedupKey.length, `${metric.id}: dedupKey`).toBeGreaterThan(5);
      expect(typeof metric.observed, `${metric.id}: observed boolean`).toBe('boolean');
      expect(['count', 'rate', 'currency', 'credits', 'distribution']).toContain(metric.unit);
      expect(metric.filters.dateRange, `${metric.id}: filters.dateRange boolean`).toBeDefined();
      expect(['user_and_org', 'user_only']).toContain(metric.filters.scope);
      expect(typeof metric.filters.channel).toBe('boolean');
    }
  });

  it('every source model referenced actually exists in prisma/schema.prisma', () => {
    expect(schemaModels.size).toBeGreaterThan(100); // sanity: we really parsed the schema
    const referencedModels = new Set<string>();
    for (const metric of METRIC_CATALOG) {
      for (const source of metric.sources) {
        referencedModels.add(source.split('.')[0]);
      }
    }
    for (const model of referencedModels) {
      expect(
        schemaModels.has(model),
        `Source model "${model}" does not exist in prisma/schema.prisma`
      ).toBe(true);
    }
  });

  it('sources only reference real models — every model is a known schema model', () => {
    const known = new Set([
      'Lead', 'LeadActivity', 'ResearchJob', 'OutreachMessage', 'EmailBounce',
      'Meeting', 'Deal', 'CreditsLedger', 'AutopilotRun', 'AgentApproval',
      'AiUsageEvent', 'AiCostRecord',
    ]);
    for (const metric of METRIC_CATALOG) {
      for (const source of metric.sources) {
        const model = source.split('.')[0];
        expect(known.has(model) || schemaModels.has(model), `${metric.id}: unknown source model ${model}`).toBe(true);
      }
    }
  });

  it('unavailable metrics carry honest reasons (never silent)', () => {
    const unavailable = METRIC_CATALOG.filter((m) => !m.available);
    expect(unavailable.length).toBeGreaterThanOrEqual(2);
    for (const metric of unavailable) {
      expect(metric.unavailableReason, `${metric.id}: reason`).toBeDefined();
      expect((metric.unavailableReason ?? '').length).toBeGreaterThan(40);
      expect(metric.sources, `${metric.id}: unavailable metrics read no sources`).toEqual([]);
    }
  });

  it('available metrics declare at least one real source', () => {
    for (const metric of METRIC_CATALOG.filter((m) => m.available)) {
      expect(metric.sources.length, `${metric.id}: sources`).toBeGreaterThan(0);
      expect(metric.unavailableReason, `${metric.id}: no reason on available metrics`).toBeUndefined();
    }
  });

  it('rate/sum metrics are labeled DERIVED (observed=false), pure counts OBSERVED', () => {
    const derivedRates = [
      'research_completion_rate',
      'research_failure_rate',
      'avg_gaps_per_analyzed_lead',
      'outreach_approval_rate',
      'email_bounce_rate',
      'reply_rate',
      'meeting_conversion_rate',
      'pipeline_conversion_rate',
      'lead_data_freshness',
    ];
    for (const id of derivedRates) {
      const def = getMetricDefinition(id);
      expect(def, `missing metric ${id}`).toBeDefined();
      expect(def?.observed, `${id} must be DERIVED`).toBe(false);
      expect(def?.unit).toBe('rate');
    }
    const derivedAggregates = [
      'deal_values_won', // sum of recorded prices
      'credits_consumed', // negated sum of deduction rows
      'provider_cost_estimate', // sum of recorded cost rows
    ];
    for (const id of derivedAggregates) {
      const def = getMetricDefinition(id);
      expect(def, `missing metric ${id}`).toBeDefined();
      expect(def?.observed, `${id} must be DERIVED`).toBe(false);
      expect(['currency', 'credits']).toContain(def?.unit);
    }
    const observed = [
      'discovery_leads_created',
      'gaps_identified_total',
      'outreach_drafts_created',
      'outreach_approved',
      'emails_sent',
      'hard_bounces',
      'replies_by_classification',
      'deals_won',
      'deals_lost',
      'team_activity_totals',
      'autopilot_runs_total',
      'autopilot_approvals',
      'provider_usage_by_type',
      'leads_with_complete_contact_data',
    ];
    for (const id of observed) {
      const def = getMetricDefinition(id);
      expect(def, `missing metric ${id}`).toBeDefined();
      expect(def?.observed, `${id} must be OBSERVED`).toBe(true);
    }
  });

  it('covers the required NEW-06 metric list', () => {
    const required = [
      'discovery_volume_by_source',
      'discovery_leads_created',
      'research_completion_rate',
      'research_failure_rate',
      'gaps_identified_total',
      'avg_gaps_per_analyzed_lead',
      'score_distribution_buckets',
      'outreach_drafts_created',
      'outreach_approved',
      'outreach_approval_rate',
      'emails_sent',
      'email_bounce_rate',
      'hard_bounces',
      'reply_rate',
      'replies_by_classification',
      'meeting_conversion_rate',
      'pipeline_stage_counts',
      'pipeline_conversion_rate',
      'deals_won',
      'deals_lost',
      'deal_values_won',
      'team_activity_totals',
      'credits_consumed',
      'autopilot_runs_total',
      'autopilot_approvals',
      'provider_usage_by_type',
      'provider_cost_estimate',
      'lead_data_freshness',
      'leads_with_complete_contact_data',
    ];
    for (const id of required) {
      expect(getMetricDefinition(id), `required metric missing: ${id}`).toBeDefined();
      expect(AVAILABLE_METRIC_IDS).toContain(id);
    }
  });

  it('sender reputation and warmup are honestly not available (never invented)', () => {
    const reputation = getMetricDefinition('sender_reputation');
    expect(reputation?.available).toBe(false);
    expect(reputation?.unavailableReason).toMatch(/no sender-reputation feed|not queryable/i);

    const warmup = getMetricDefinition('email_warmup_progress');
    expect(warmup?.available).toBe(false);
    expect(warmup?.unavailableReason ?? '').toMatch(/warmup is NOT implemented/i);
  });

  it('formulas reference the real models they query', () => {
    const spot: Array<[string, RegExp]> = [
      ['discovery_leads_created', /COUNT\(Lead\)/],
      ['research_completion_rate', /ResearchJob/],
      ['gaps_identified_total', /gap_analysis_completed/],
      ['emails_sent', /sentAt/],
      ['hard_bounces', /EmailBounce/],
      ['meeting_conversion_rate', /Meeting/],
      ['pipeline_conversion_rate', /Deal/],
      ['credits_consumed', /CreditsLedger/],
      ['autopilot_approvals', /AgentApproval/],
      ['provider_usage_by_type', /AiUsageEvent/],
      ['provider_cost_estimate', /AiCostRecord/],
    ];
    for (const [id, pattern] of spot) {
      const def = getMetricDefinition(id);
      expect(def?.formula, `${id} formula`).toMatch(pattern);
    }
  });

  it('scope flags match which models carry orgId (user_only for userId-only models)', () => {
    const userOnly = [
      'research_completion_rate',
      'outreach_drafts_created',
      'emails_sent',
      'hard_bounces',
      'credits_consumed',
      'autopilot_runs_total',
      'autopilot_approvals',
      'provider_usage_by_type',
    ];
    for (const id of userOnly) {
      expect(getMetricDefinition(id)?.filters.scope, `${id} scope`).toBe('user_only');
    }
    const orgScoped = ['discovery_leads_created', 'team_activity_totals', 'deals_won'];
    for (const id of orgScoped) {
      expect(getMetricDefinition(id)?.filters.scope, `${id} scope`).toBe('user_and_org');
    }
  });

  it('exports complete id lists and lookups', () => {
    expect(ALL_METRIC_IDS.length).toBe(METRIC_CATALOG.length);
    expect(AVAILABLE_METRIC_IDS.length).toBe(METRIC_CATALOG.filter((m) => m.available).length);
    expect(getMetricDefinition('does_not_exist')).toBeUndefined();
    expect(getMetricDefinition('emails_sent')?.id).toBe('emails_sent');
  });

  it('status vocabularies are non-empty and disjoint', () => {
    expect(EMAIL_SENT_STATUSES.length).toBeGreaterThan(0);
    expect(OUTREACH_SEND_PIPELINE_STATUSES.length).toBeGreaterThan(0);
    const won = new Set<string>(DEAL_WON_STATUSES);
    for (const lost of DEAL_LOST_STATUSES) {
      expect(won.has(lost), `status "${lost}" cannot be both won and lost`).toBe(false);
    }
    expect(SCORE_DISTRIBUTION_BUCKETS.length).toBe(5);
    expect(SCORE_DISTRIBUTION_BUCKETS[0].min).toBe(0);
    expect(SCORE_DISTRIBUTION_BUCKETS[4].max).toBe(100);
  });

  it('every category in the catalog is a declared category', () => {
    for (const metric of METRIC_CATALOG) {
      expect(METRIC_CATEGORIES).toContain(metric.category);
    }
  });
});

describe('catalog type guard sanity', () => {
  it('a definition object satisfies the interface shape', () => {
    const first: MetricDefinition = METRIC_CATALOG[0];
    expect(first).toHaveProperty('id');
    expect(first).toHaveProperty('formula');
    expect(first).toHaveProperty('dedupKey');
    expect(first).toHaveProperty('observed');
    expect(first).toHaveProperty('available');
  });
});
