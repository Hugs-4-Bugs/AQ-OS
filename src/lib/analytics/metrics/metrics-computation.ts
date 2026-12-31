// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Metrics Computation (NEW-06, issue #212)
//
// Computes the metrics declared in metric-catalog.ts from REAL data
// with the exact formulas documented there.
//
// RULES (NEW-06 honesty contract):
//   - Every query is tenant-scoped (userId, or the workspace
//     OR(userId, orgId) convention from src/lib/analytics-engine.ts for
//     models that carry orgId). Models without an orgId column are
//     scoped to userId only — never to a fabricated org scope.
//   - Window filtering uses the timestamp field documented per metric
//     (createdAt by default; sentAt for email sends; updatedAt for the
//     freshness numerator; requestedAt for agent approvals).
//   - Observed counts vs derived ratios: the observed flag always
//     comes from the catalog — ratios/sums are labeled DERIVED.
//   - A ratio with a zero denominator is reported as null with an
//     honest note — never as an invented 0%/100%.
//   - Metrics that cannot be computed (no data / no permission / query
//     failure) land in `unavailable` with a reason, never as a value.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  METRIC_CATALOG,
  getMetricDefinition,
  DEAL_WON_STATUSES,
  DEAL_LOST_STATUSES,
  EMAIL_SENT_STATUSES,
  OUTREACH_SEND_PIPELINE_STATUSES,
  SCORE_DISTRIBUTION_BUCKETS,
  type MetricCategory,
  type MetricUnit,
} from './metric-catalog';
import { reconcileProviderSources } from './source-reconciliation';

// ── Types ───────────────────────────────────────────────────────────

export interface ComputeMetricsParams {
  userId: string;
  /** Workspace scope (models with an orgId column only). */
  orgId?: string | null;
  from: Date;
  to: Date;
  /** Restrict to a subset (defaults to every available metric). */
  metricIds?: string[];
  /** Optional channel filter for outreach-channel metrics (email|whatsapp|linkedin|instagram). */
  channel?: string;
  /**
   * Effective permissions of the caller. teamRead gates
   * team_activity_totals (per-user attribution of workspace members).
   */
  permissions?: { teamRead?: boolean };
}

export interface ComputedMetric {
  id: string;
  label: string;
  value: number | Record<string, number> | null;
  observed: boolean;
  unit: MetricUnit;
  computedAt: string;
  window: { from: string; to: string };
  /** Honest qualifier (e.g. "denominator is 0 — no rate computed"). */
  note?: string;
}

export interface UnavailableMetric {
  id: string;
  reason: string;
}

export interface ComputeMetricsResult {
  metrics: ComputedMetric[];
  unavailable: UnavailableMetric[];
  window: { from: string; to: string };
}

// ── Catalog summary ─────────────────────────────────────────────────

export interface MetricsCatalogSummary {
  total: number;
  available: number;
  unavailable: number;
  categories: Array<{ category: MetricCategory; total: number; metricIds: string[] }>;
}

/** Deterministic summary of the metric catalog (no timestamps). */
export function getMetricsCatalogSummary(): MetricsCatalogSummary {
  const byCategory = new Map<MetricCategory, string[]>();
  for (const metric of METRIC_CATALOG) {
    const list = byCategory.get(metric.category) ?? [];
    list.push(metric.id);
    byCategory.set(metric.category, list);
  }
  const categories = Array.from(byCategory.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, metricIds]) => ({ category, total: metricIds.length, metricIds }));
  const unavailable = METRIC_CATALOG.filter((m) => !m.available).length;
  return {
    total: METRIC_CATALOG.length,
    available: METRIC_CATALOG.length - unavailable,
    unavailable,
    categories,
  };
}

// ── Scope + window helpers ──────────────────────────────────────────

/** Workspace scope: the caller's rows plus their workspace's rows
 *  (OR convention from src/lib/analytics-engine.ts). */
function tenantWhere(userId: string, orgId?: string | null): Record<string, unknown> {
  return orgId ? { OR: [{ userId }, { orgId }] } : { userId };
}

function window(from: Date, to: Date): { gte: Date; lte: Date } {
  return { gte: from, lte: to };
}

/** Deduplicate findMany rows by their unique id (catalog dedupKey:
 *  "per row"). Returns the distinct rows in original order. */
function dedupeById<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

/** Stable key ordering for distribution values. */
function sortedRecord(entries: Array<[string, number]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    out[key] = value;
  }
  return out;
}

/** Safe metadata JSON parse → Record or null. */
function parseMetadata(metadata: unknown): Record<string, unknown> | null {
  if (typeof metadata !== 'string' || metadata.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── Computation context ─────────────────────────────────────────────

interface ComputeContext {
  userId: string;
  orgId: string | null;
  from: Date;
  to: Date;
  channel?: string;
  teamRead: boolean;
  /** Internal cache for shared sub-values (e.g. emails_sent). */
  cache: Map<string, number>;
}

function metricShell(
  id: string,
  ctx: ComputeContext,
  value: ComputedMetric['value'],
  note?: string
): ComputedMetric {
  const def = getMetricDefinition(id);
  return {
    id,
    label: def?.label ?? id,
    value,
    observed: def?.observed ?? false,
    unit: def?.unit ?? 'count',
    computedAt: new Date().toISOString(),
    window: { from: ctx.from.toISOString(), to: ctx.to.toISOString() },
    ...(note ? { note } : {}),
  };
}

// ── Shared sub-computations (used by multiple metrics) ─────────────

async function countLeadsCreated(ctx: ComputeContext): Promise<number> {
  return db.lead.count({
    where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
  });
}

async function countEmailsSent(ctx: ComputeContext): Promise<number> {
  return db.outreachMessage.count({
    where: {
      userId: ctx.userId,
      channel: 'email',
      status: { in: [...EMAIL_SENT_STATUSES] },
      sentAt: window(ctx.from, ctx.to),
    },
  });
}

async function countOutreachDrafts(ctx: ComputeContext): Promise<number> {
  return db.outreachMessage.count({
    where: {
      userId: ctx.userId,
      ...(ctx.channel ? { channel: ctx.channel } : {}),
      createdAt: window(ctx.from, ctx.to),
    },
  });
}

async function countOutreachApproved(ctx: ComputeContext): Promise<number> {
  return db.outreachMessage.count({
    where: {
      userId: ctx.userId,
      ...(ctx.channel ? { channel: ctx.channel } : {}),
      status: { in: [...OUTREACH_SEND_PIPELINE_STATUSES] },
      createdAt: window(ctx.from, ctx.to),
    },
  });
}

async function countHardBounces(ctx: ComputeContext): Promise<number> {
  return db.emailBounce.count({
    where: { userId: ctx.userId, bounceType: 'hard', createdAt: window(ctx.from, ctx.to) },
  });
}

async function countDealStatus(ctx: ComputeContext, statuses: readonly string[]): Promise<number> {
  return db.deal.count({
    where: {
      ...tenantWhere(ctx.userId, ctx.orgId),
      status: { in: [...statuses] },
      createdAt: window(ctx.from, ctx.to),
    },
  });
}

async function cached(ctx: ComputeContext, key: string, fn: () => Promise<number>): Promise<number> {
  if (!ctx.cache.has(key)) {
    ctx.cache.set(key, await fn());
  }
  return ctx.cache.get(key) as number;
}

// ── Individual metric handlers ─────────────────────────────────────

type MetricHandler = (ctx: ComputeContext) => Promise<ComputedMetric>;

const HANDLERS: Record<string, MetricHandler> = {
  async discovery_volume_by_source(ctx) {
    const rows = await db.lead.groupBy({
      by: ['source'],
      _count: { _all: true },
      where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
    });
    const value = sortedRecord(
      rows.map((r) => [r.source ?? 'unknown', Number(r._count?._all ?? 0)] as [string, number])
    );
    return metricShell('discovery_volume_by_source', ctx, value);
  },

  async discovery_leads_created(ctx) {
    return metricShell('discovery_leads_created', ctx, await countLeadsCreated(ctx));
  },

  async research_completion_rate(ctx) {
    const [completed, total] = await Promise.all([
      db.researchJob.count({
        where: { userId: ctx.userId, status: 'completed', createdAt: window(ctx.from, ctx.to) },
      }),
      db.researchJob.count({ where: { userId: ctx.userId, createdAt: window(ctx.from, ctx.to) } }),
    ]);
    return metricShell(
      'research_completion_rate',
      ctx,
      total > 0 ? completed / total : null,
      total > 0 ? undefined : 'No research jobs in the selected window — no rate computed.'
    );
  },

  async research_failure_rate(ctx) {
    const [failed, total] = await Promise.all([
      db.researchJob.count({
        where: { userId: ctx.userId, status: 'failed', createdAt: window(ctx.from, ctx.to) },
      }),
      db.researchJob.count({ where: { userId: ctx.userId, createdAt: window(ctx.from, ctx.to) } }),
    ]);
    return metricShell(
      'research_failure_rate',
      ctx,
      total > 0 ? failed / total : null,
      total > 0 ? undefined : 'No research jobs in the selected window — no rate computed.'
    );
  },

  async gaps_identified_total(ctx) {
    const rows = dedupeById(
      await db.leadActivity.findMany({
        where: {
          type: 'gap_analysis_completed',
          ...tenantWhere(ctx.userId, ctx.orgId),
          createdAt: window(ctx.from, ctx.to),
        },
        select: { id: true, metadata: true },
      })
    );
    let total = 0;
    for (const row of rows) {
      const meta = parseMetadata(row.metadata);
      const gapCount = meta?.gapCount;
      if (typeof gapCount === 'number' && Number.isFinite(gapCount)) total += gapCount;
    }
    return metricShell('gaps_identified_total', ctx, total);
  },

  async avg_gaps_per_analyzed_lead(ctx) {
    const rows = dedupeById(
      await db.leadActivity.findMany({
        where: {
          type: 'gap_analysis_completed',
          ...tenantWhere(ctx.userId, ctx.orgId),
          createdAt: window(ctx.from, ctx.to),
        },
        select: { id: true, leadId: true, metadata: true },
      })
    );
    let gaps = 0;
    const leadIds = new Set<string>();
    for (const row of rows) {
      leadIds.add(row.leadId);
      const meta = parseMetadata(row.metadata);
      const gapCount = meta?.gapCount;
      if (typeof gapCount === 'number' && Number.isFinite(gapCount)) gaps += gapCount;
    }
    return metricShell(
      'avg_gaps_per_analyzed_lead',
      ctx,
      leadIds.size > 0 ? gaps / leadIds.size : null,
      leadIds.size > 0 ? undefined : 'No gap analyses in the selected window — no average computed.'
    );
  },

  async score_distribution_buckets(ctx) {
    const rows = await db.lead.groupBy({
      by: ['replyScore'],
      _count: { _all: true },
      where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
    });
    const buckets: Record<string, number> = {};
    for (const bucket of SCORE_DISTRIBUTION_BUCKETS) buckets[bucket.id] = 0;
    for (const row of rows) {
      const score = typeof row.replyScore === 'number' ? row.replyScore : 0;
      const count = Number(row._count?._all ?? 0);
      const bucket = SCORE_DISTRIBUTION_BUCKETS.find((b) => score >= b.min && score <= b.max);
      if (bucket) buckets[bucket.id] += count;
    }
    return metricShell('score_distribution_buckets', ctx, sortedRecord(Object.entries(buckets)));
  },

  async outreach_drafts_created(ctx) {
    return metricShell('outreach_drafts_created', ctx, await cached(ctx, 'outreach_drafts', () => countOutreachDrafts(ctx)));
  },

  async outreach_approved(ctx) {
    return metricShell('outreach_approved', ctx, await cached(ctx, 'outreach_approved', () => countOutreachApproved(ctx)));
  },

  async outreach_approval_rate(ctx) {
    const [approved, drafts] = await Promise.all([
      cached(ctx, 'outreach_approved', () => countOutreachApproved(ctx)),
      cached(ctx, 'outreach_drafts', () => countOutreachDrafts(ctx)),
    ]);
    return metricShell(
      'outreach_approval_rate',
      ctx,
      drafts > 0 ? approved / drafts : null,
      drafts > 0 ? undefined : 'No outreach drafts in the selected window — no rate computed.'
    );
  },

  async emails_sent(ctx) {
    return metricShell('emails_sent', ctx, await cached(ctx, 'emails_sent', () => countEmailsSent(ctx)));
  },

  async hard_bounces(ctx) {
    return metricShell('hard_bounces', ctx, await cached(ctx, 'hard_bounces', () => countHardBounces(ctx)));
  },

  async email_bounce_rate(ctx) {
    const [bounces, sent] = await Promise.all([
      cached(ctx, 'hard_bounces', () => countHardBounces(ctx)),
      cached(ctx, 'emails_sent', () => countEmailsSent(ctx)),
    ]);
    return metricShell(
      'email_bounce_rate',
      ctx,
      sent > 0 ? bounces / sent : null,
      sent > 0 ? undefined : 'No emails sent in the selected window — no bounce rate computed.'
    );
  },

  async reply_rate(ctx) {
    const [replies, sent] = await Promise.all([
      db.outreachMessage.count({
        where: {
          userId: ctx.userId,
          channel: 'email',
          status: 'replied',
          sentAt: window(ctx.from, ctx.to),
        },
      }),
      cached(ctx, 'emails_sent', () => countEmailsSent(ctx)),
    ]);
    return metricShell(
      'reply_rate',
      ctx,
      sent > 0 ? replies / sent : null,
      sent > 0 ? undefined : 'No emails sent in the selected window — no reply rate computed.'
    );
  },

  async replies_by_classification(ctx) {
    const rows = dedupeById(
      await db.leadActivity.findMany({
        where: {
          type: 'reply_classified',
          ...tenantWhere(ctx.userId, ctx.orgId),
          createdAt: window(ctx.from, ctx.to),
        },
        select: { id: true, metadata: true },
      })
    );
    const counts = new Map<string, number>();
    for (const row of rows) {
      const meta = parseMetadata(row.metadata);
      const intent = meta?.intent;
      const key = typeof intent === 'string' && intent.length > 0 ? intent : 'unclassified';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return metricShell('replies_by_classification', ctx, sortedRecord(Array.from(counts.entries())));
  },

  async meeting_conversion_rate(ctx) {
    const rows = await db.meeting.groupBy({
      by: ['status'],
      _count: { _all: true },
      where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
    });
    let held = 0;
    let scheduled = 0;
    for (const row of rows) {
      const count = Number(row._count?._all ?? 0);
      if (row.status === 'completed') held += count;
      if (['scheduled', 'confirmed', 'rescheduled', 'completed', 'cancelled'].includes(row.status)) {
        scheduled += count;
      }
    }
    return metricShell(
      'meeting_conversion_rate',
      ctx,
      scheduled > 0 ? held / scheduled : null,
      scheduled > 0 ? undefined : 'No scheduled meetings in the selected window — no rate computed.'
    );
  },

  async pipeline_stage_counts(ctx) {
    const rows = await db.lead.groupBy({
      by: ['stage'],
      _count: { _all: true },
      where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
    });
    const value = sortedRecord(
      rows.map((r) => [r.stage ?? 'unknown', Number(r._count?._all ?? 0)] as [string, number])
    );
    return metricShell('pipeline_stage_counts', ctx, value);
  },

  async pipeline_conversion_rate(ctx) {
    const [won, lost] = await Promise.all([
      cached(ctx, 'deals_won', () => countDealStatus(ctx, DEAL_WON_STATUSES)),
      cached(ctx, 'deals_lost', () => countDealStatus(ctx, DEAL_LOST_STATUSES)),
    ]);
    const decided = won + lost;
    return metricShell(
      'pipeline_conversion_rate',
      ctx,
      decided > 0 ? won / decided : null,
      decided > 0 ? undefined : 'No won or lost deals in the selected window — no rate computed.'
    );
  },

  async deals_won(ctx) {
    return metricShell('deals_won', ctx, await cached(ctx, 'deals_won', () => countDealStatus(ctx, DEAL_WON_STATUSES)));
  },

  async deals_lost(ctx) {
    return metricShell('deals_lost', ctx, await cached(ctx, 'deals_lost', () => countDealStatus(ctx, DEAL_LOST_STATUSES)));
  },

  async deal_values_won(ctx) {
    const agg = await db.deal.aggregate({
      _sum: { finalPrice: true },
      where: {
        ...tenantWhere(ctx.userId, ctx.orgId),
        status: { in: [...DEAL_WON_STATUSES] },
        createdAt: window(ctx.from, ctx.to),
      },
    });
    const sum = agg?._sum?.finalPrice;
    return metricShell(
      'deal_values_won',
      ctx,
      typeof sum === 'number' && Number.isFinite(sum) ? sum : 0,
      'Sum of recorded Deal.finalPrice over won deals; null finalPrice contributes 0. Amounts are per-deal currency (default USD), not converted.'
    );
  },

  async team_activity_totals(ctx) {
    const rows = await db.leadActivity.groupBy({
      by: ['userId'],
      _count: { _all: true },
      where: { ...tenantWhere(ctx.userId, ctx.orgId), createdAt: window(ctx.from, ctx.to) },
    });
    const value = sortedRecord(
      rows.map((r) => [r.userId ?? 'unassigned', Number(r._count?._all ?? 0)] as [string, number])
    );
    return metricShell('team_activity_totals', ctx, value);
  },

  async credits_consumed(ctx) {
    const agg = await db.creditsLedger.aggregate({
      _sum: { credits: true },
      where: {
        userId: ctx.userId,
        credits: { lt: 0 },
        createdAt: window(ctx.from, ctx.to),
      },
    });
    const sum = agg?._sum?.credits;
    return metricShell(
      'credits_consumed',
      ctx,
      typeof sum === 'number' && Number.isFinite(sum) ? -sum : 0,
      'Derived aggregate: negated sum of negative (deduction) ledger rows. Positive rows (top-ups, refunds) are excluded.'
    );
  },

  async autopilot_runs_total(ctx) {
    return db.autopilotRun.count({
      where: { userId: ctx.userId, createdAt: window(ctx.from, ctx.to) },
    }).then((n) => metricShell('autopilot_runs_total', ctx, n));
  },

  async autopilot_approvals(ctx) {
    return db.agentApproval
      .count({
        where: { userId: ctx.userId, status: 'approved', requestedAt: window(ctx.from, ctx.to) },
      })
      .then((n) => metricShell('autopilot_approvals', ctx, n));
  },

  async provider_usage_by_type(ctx) {
    const rows = await db.aiUsageEvent.groupBy({
      by: ['provider'],
      _count: { _all: true },
      where: { userId: ctx.userId, createdAt: window(ctx.from, ctx.to) },
    });
    const value = sortedRecord(
      rows.map((r) => [r.provider ?? 'unknown', Number(r._count?._all ?? 0)] as [string, number])
    );
    return metricShell('provider_usage_by_type', ctx, value);
  },

  async provider_cost_estimate(ctx) {
    const rows = await db.aiCostRecord.groupBy({
      by: ['model'],
      _sum: { costUsd: true },
      where: { userId: ctx.userId, createdAt: window(ctx.from, ctx.to) },
    });
    const value = sortedRecord(
      rows.map((r) => [r.model ?? 'unknown', Number(r._sum?.costUsd ?? 0)] as [string, number])
    );
    return metricShell(
      'provider_cost_estimate',
      ctx,
      value,
      'Derived estimate: sum of recorded AiCostRecord.costUsd per model. Usage without a recorded cost row contributes 0; no price is invented.'
    );
  },

  async provider_source_reconciliation(ctx) {
    // #240 — observed cross-source counts from source-reconciliation.ts
    // (same tenant scope: AiUsageEvent/AiCostRecord are userId-only
    // models, so orgId is not part of the query).
    const report = await reconcileProviderSources({
      actor: { id: ctx.userId, orgId: ctx.orgId },
      from: ctx.from,
      to: ctx.to,
    });
    if (report.status === 'too_large') {
      return metricShell('provider_source_reconciliation', ctx, null, report.reason);
    }
    return metricShell(
      'provider_source_reconciliation',
      ctx,
      {
        matched: report.matched ?? 0,
        usage_without_cost: report.usageWithoutCost ?? 0,
        cost_without_usage: report.costWithoutUsage ?? 0,
        duplicate_usage_request_ids: report.duplicateUsageRequestIds.length,
        duplicate_cost_keys: report.duplicateCostKeys.length,
      },
      'Observed cross-source counts (linkage: AiUsageEvent.requestId ↔ AiCostRecord.requestId; cost rows with a null requestId are unlinkable and counted under cost_without_usage). Full report with sampled ids: GET /api/analytics/metrics/reconciliation.'
    );
  },

  async lead_data_freshness(ctx) {
    const [touched, population] = await Promise.all([
      db.lead.count({
        where: {
          ...tenantWhere(ctx.userId, ctx.orgId),
          isActive: true,
          updatedAt: window(ctx.from, ctx.to),
        },
      }),
      db.lead.count({
        where: {
          ...tenantWhere(ctx.userId, ctx.orgId),
          isActive: true,
          createdAt: { lte: ctx.to },
        },
      }),
    ]);
    return metricShell(
      'lead_data_freshness',
      ctx,
      population > 0 ? touched / population : null,
      population > 0 ? undefined : 'No active leads in scope — no freshness share computed.'
    );
  },

  async leads_with_complete_contact_data(ctx) {
    const count = await db.lead.count({
      where: {
        ...tenantWhere(ctx.userId, ctx.orgId),
        email: { not: null },
        phone: { not: null },
        createdAt: window(ctx.from, ctx.to),
      },
    });
    return metricShell('leads_with_complete_contact_data', ctx, count);
  },
};

// ── Entry point ────────────────────────────────────────────────────

/**
 * Compute the requested metrics (or every available metric) for a
 * bounded window. Tenant scoping is applied on every query.
 */
export async function computeMetrics(params: ComputeMetricsParams): Promise<ComputeMetricsResult> {
  const { userId, orgId, from, to, metricIds, channel, permissions } = params;

  if (!from || !to || from > to) {
    throw new Error('Invalid window: from must be <= to');
  }

  const ctx: ComputeContext = {
    userId,
    orgId: orgId ?? null,
    from,
    to,
    channel: channel && channel.length > 0 ? channel : undefined,
    teamRead: permissions?.teamRead === true,
    cache: new Map<string, number>(),
  };

  const requested =
    metricIds && metricIds.length > 0
      ? metricIds
      : METRIC_CATALOG.filter((m) => m.available).map((m) => m.id);

  const metrics: ComputedMetric[] = [];
  const unavailable: UnavailableMetric[] = [];

  for (const id of requested) {
    const def = getMetricDefinition(id);
    if (!def) {
      unavailable.push({ id, reason: 'Unknown metric id — not in the metric catalog.' });
      continue;
    }
    if (!def.available) {
      unavailable.push({
        id,
        reason: def.unavailableReason ?? 'Metric is declared not available in the catalog.',
      });
      continue;
    }
    if (id === 'team_activity_totals' && !ctx.teamRead) {
      unavailable.push({
        id,
        reason:
          'Requires the team:read permission (workspace member attribution). The metric is withheld rather than scoped down silently.',
      });
      continue;
    }
    const handler = HANDLERS[id];
    if (!handler) {
      unavailable.push({ id, reason: 'No computation handler is implemented for this metric.' });
      continue;
    }
    try {
      metrics.push(await handler(ctx));
    } catch (error) {
      // Honest failure: the metric is reported unavailable with the
      // query error — never a fabricated value.
      unavailable.push({
        id,
        reason: `Computation query failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  return {
    metrics,
    unavailable,
    window: { from: from.toISOString(), to: to.toISOString() },
  };
}
