// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Provider Source-Event Reconciliation (NEW-06, #240)
//
// Cross-source reconciliation of the two independent AI telemetry
// tables (verified against prisma/schema.prisma):
//
//   - AiUsageEvent  — durable provider USAGE telemetry written by
//     src/lib/ai/ai-provider.ts (what the adapter reports). Carries
//     `requestId String @unique` (always present) — one row per
//     provider attempt, so a retry cannot collide and a repeated
//     write is idempotent.
//   - AiCostRecord  — per-model COST rows written by
//     src/lib/ai-cost-tracker.ts. Carries `requestId String?`
//     (NULLABLE — legacy/feature rows may be written without one).
//     There is NO usage-event id column on AiCostRecord.
//
// DOCUMENTED LINKAGE KEY (the only join the schema supports):
//   AiUsageEvent.requestId  ↔  AiCostRecord.requestId
// Both models carry requestId, so a cost row whose requestId is
// non-null is matched against usage events by that key. A cost row
// with a NULL requestId cannot be linked to ANY usage event by any
// key the schema offers — it is reported as unlinkable (counted under
// costWithoutUsage, never silently dropped, never "matched" by guess).
//
// HONESTY CONTRACT (#240):
//   - Every number is an OBSERVED count computable from the loaded
//     rows — no derived estimates, no invented costs.
//   - Usage events sharing a requestId should be impossible
//     (requestId is @unique at the DB level) — duplicates are still
//     counted DEFENSIVELY; this service never assumes the constraint.
//   - Unrecorded cost is NEVER estimated (constant below) — see the
//     provider usage/spend separation: AiUsageEvent deliberately
//     records usage, not prices; AiCostRecord records prices.
//   - Windows are bounded: at most MAX_RECONCILE_ROWS rows are loaded
//     per source. Beyond that the service refuses with an honest
//     `too_large` result — never a partial reconciliation.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

/** Hard per-source row bound for one reconciliation pass. */
export const MAX_RECONCILE_ROWS = 10_000;

/** Default reconciliation window when windowDays is not supplied. */
export const DEFAULT_RECONCILE_WINDOW_DAYS = 30;

/** Route-level bounds for ?windowDays= (enforced by the route; the
 *  service only sanity-normalizes). */
export const MIN_RECONCILE_WINDOW_DAYS = 7;
export const MAX_RECONCILE_WINDOW_DAYS = 90;

/** Max sampled duplicate keys returned per source (bounded output). */
export const MAX_SAMPLE_DUPLICATE_KEYS = 10;

/** Constant honesty: cost for usage without a cost row is never estimated. */
export const UNRECORDED_COST_ESTIMATE =
  'never estimated — see provider-spend separation (AiUsageEvent records usage, AiCostRecord records cost; no price is invented for usage without a cost row)' as const;

/** Caller identity. AiUsageEvent/AiCostRecord carry userId ONLY (no
 *  orgId column), so reconciliation is scoped to the caller's userId. */
export interface ReconciliationActor {
  id: string;
  /** Present for honesty in notes only — these models have no orgId column. */
  orgId?: string | null;
}

export interface ReconcileProviderSourcesParams {
  actor: ReconciliationActor;
  /** Window length in days ending now (default 30). */
  windowDays?: number;
  /** Explicit window override — used by the metric computation which
   *  already holds a from/to pair. Takes precedence over windowDays. */
  from?: Date;
  to?: Date;
}

export interface ReconciliationReport {
  /** ok = full observed report; too_large = honest refusal (no partial counts). */
  status: 'ok' | 'too_large';
  window: { from: string; to: string; windowDays: number };
  /** Usage events whose requestId appears on ≥1 cost row. null when too_large. */
  matched: number | null;
  /** Usage events with no cost row carrying their requestId. null when too_large. */
  usageWithoutCost: number | null;
  /** Cost rows keyed to no loaded usage event, plus null-requestId (unlinkable) rows. null when too_large. */
  costWithoutUsage: number | null;
  /** ≤10 sampled requestIds shared by >1 usage event (should be none — counted defensively). */
  duplicateUsageRequestIds: string[];
  /** ≤10 sampled requestIds shared by >1 cost row (null keys cannot duplicate). */
  duplicateCostKeys: string[];
  /** Constant honesty marker — never an estimate. */
  unrecordedCostEstimate: typeof UNRECORDED_COST_ESTIMATE;
  /** Rows actually loaded (probe counts when too_large: capped at MAX+1). */
  usageRowsLoaded: number;
  costRowsLoaded: number;
  /** Honesty notes: linkage explanation, scoping, unlinkable breakdown. */
  notes: string[];
  /** Present only when status === 'too_large'. */
  reason?: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function normalizeWindowDays(windowDays: number | undefined): number {
  if (typeof windowDays !== 'number' || !Number.isFinite(windowDays) || windowDays <= 0) {
    return DEFAULT_RECONCILE_WINDOW_DAYS;
  }
  return Math.floor(windowDays);
}

/** Base honesty notes — present on every report so linkage is always explained. */
function linkageNotes(costRowsWithoutKey: number, actor: ReconciliationActor): string[] {
  const notes = [
    'Linkage key: AiUsageEvent.requestId (unique per provider attempt) matched against AiCostRecord.requestId (nullable). AiCostRecord has no usage-event id column, so cost rows without a requestId cannot be linked to any usage event.',
    'matched counts usage events whose requestId appears on at least one cost row; usageWithoutCost = usage rows loaded − matched; costWithoutUsage counts cost rows keyed to no loaded usage event plus unlinkable (null requestId) rows. All counts are observed from loaded rows — never estimated.',
    `Tenant scope: AiUsageEvent and AiCostRecord carry userId only, so reconciliation is scoped to the caller's userId${actor.orgId ? ' (orgId is not a column on these models — an org-bound caller still reconciles only their own AI rows)' : ''}.`,
  ];
  if (costRowsWithoutKey > 0) {
    notes.push(
      `${costRowsWithoutKey} cost row(s) have a null requestId — unlinkable by any key and counted under costWithoutUsage (NOT proven orphans: they may correspond to usage events the schema cannot express).`
    );
  }
  return notes;
}

/**
 * Reconcile AiUsageEvent rows against AiCostRecord rows for the
 * caller's tenant over a bounded window. Loads at most
 * MAX_RECONCILE_ROWS rows per source; beyond that it returns an
 * honest `too_large` refusal with NO partial counts.
 */
export async function reconcileProviderSources(
  params: ReconcileProviderSourcesParams
): Promise<ReconciliationReport> {
  const { actor } = params;
  const windowDays = normalizeWindowDays(params.windowDays);
  const to = params.to ?? new Date();
  const from = params.from ?? new Date(to.getTime() - windowDays * MS_PER_DAY);
  const spanDays = Math.round(((to.getTime() - from.getTime()) / MS_PER_DAY) * 10) / 10;

  const windowPayload = {
    from: from.toISOString(),
    to: to.toISOString(),
    windowDays: spanDays,
  };

  // Tenant scope: userId only (neither model has an orgId column).
  const usageWhere = { userId: actor.id, createdAt: { gte: from, lte: to } };
  const costWhere = { userId: actor.id, createdAt: { gte: from, lte: to } };

  // Probe with MAX + 1 rows: if we get more than MAX back, the true
  // row count exceeds the bound and we refuse rather than reconcile
  // a truncated (partial) window.
  const [usageRows, costRows] = await Promise.all([
    db.aiUsageEvent.findMany({
      where: usageWhere,
      select: { id: true, requestId: true },
      orderBy: { createdAt: 'asc' },
      take: MAX_RECONCILE_ROWS + 1,
    }),
    db.aiCostRecord.findMany({
      where: costWhere,
      select: { id: true, requestId: true },
      orderBy: { createdAt: 'asc' },
      take: MAX_RECONCILE_ROWS + 1,
    }),
  ]);

  if (usageRows.length > MAX_RECONCILE_ROWS || costRows.length > MAX_RECONCILE_ROWS) {
    const which =
      usageRows.length > MAX_RECONCILE_ROWS && costRows.length > MAX_RECONCILE_ROWS
        ? 'usage events and cost records'
        : usageRows.length > MAX_RECONCILE_ROWS
          ? 'usage events'
          : 'cost records';
    const reason =
      `Window (${spanDays} days) contains more than ${MAX_RECONCILE_ROWS} ${which} — ` +
      `reconciliation refuses to report partial counts. Narrow the window (the route supports 7-90 days).`;
    return {
      status: 'too_large',
      window: windowPayload,
      matched: null,
      usageWithoutCost: null,
      costWithoutUsage: null,
      duplicateUsageRequestIds: [],
      duplicateCostKeys: [],
      unrecordedCostEstimate: UNRECORDED_COST_ESTIMATE,
      usageRowsLoaded: usageRows.length,
      costRowsLoaded: costRows.length,
      notes: [...linkageNotes(costRows.filter((r) => !r.requestId).length, actor), reason],
      reason,
    };
  }

  // ── Defensive duplicate detection (never assume the DB constraint) ──
  const usageKeyCounts = new Map<string, number>();
  for (const row of usageRows) {
    const key = row.requestId;
    usageKeyCounts.set(key, (usageKeyCounts.get(key) ?? 0) + 1);
  }
  const duplicateUsageRequestIds = Array.from(usageKeyCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .slice(0, MAX_SAMPLE_DUPLICATE_KEYS);

  const costKeyCounts = new Map<string, number>();
  let costRowsWithoutKey = 0;
  for (const row of costRows) {
    const key = row.requestId;
    if (!key) {
      costRowsWithoutKey += 1;
      continue;
    }
    costKeyCounts.set(key, (costKeyCounts.get(key) ?? 0) + 1);
  }
  const duplicateCostKeys = Array.from(costKeyCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .slice(0, MAX_SAMPLE_DUPLICATE_KEYS);

  // ── Observed matching over the loaded rows ──
  // Both sides are counted PER ROW so the invariants hold:
  //   matched + usageWithoutCost = usageRowsLoaded
  //   (cost rows matched to a usage event) + costWithoutUsage = costRowsLoaded
  const usageRequestIds = new Set(usageRows.map((row) => row.requestId));

  let matched = 0;
  for (const row of usageRows) {
    if (costKeyCounts.has(row.requestId)) matched += 1;
  }
  const usageWithoutCost = usageRows.length - matched;

  let costWithoutUsage = 0;
  for (const row of costRows) {
    // Null-requestId rows are unlinkable — they can match no usage row.
    if (!row.requestId || !usageRequestIds.has(row.requestId)) costWithoutUsage += 1;
  }

  const notes = linkageNotes(costRowsWithoutKey, actor);
  if (duplicateUsageRequestIds.length > 0) {
    notes.push(
      `${duplicateUsageRequestIds.length}+ requestId(s) appear on more than one usage event — the schema's @unique constraint should prevent this; duplicates are counted defensively, never dropped (first ${MAX_SAMPLE_DUPLICATE_KEYS} sampled).`
    );
  }
  if (duplicateCostKeys.length > 0) {
    notes.push(
      `${duplicateCostKeys.length}+ requestId(s) appear on more than one cost row — multiple cost rows per request are counted as one match on the usage side (first ${MAX_SAMPLE_DUPLICATE_KEYS} sampled).`
    );
  }

  return {
    status: 'ok',
    window: windowPayload,
    matched,
    usageWithoutCost,
    costWithoutUsage,
    duplicateUsageRequestIds,
    duplicateCostKeys,
    unrecordedCostEstimate: UNRECORDED_COST_ESTIMATE,
    usageRowsLoaded: usageRows.length,
    costRowsLoaded: costRows.length,
    notes,
  };
}
