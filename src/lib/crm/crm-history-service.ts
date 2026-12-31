// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — CRM History Service (NEW-05, issue #236)
//
// Per-lead stage history + pipeline auditability built on the
// LeadStageHistory table (added NEW-05). HONESTY CONTRACT:
//   • LeadStageHistory is authoritative from this version forward —
//     there is NO backfill; earlier transitions exist only as
//     LeadActivity stage_change entries (still readable via
//     getLeadActivityHistory / the merged view in getLeadStageHistory).
//   • Averages are null when there is no data — never a fabricated 0
//     or a hardcoded "plausible" number.
//   • by-campaign reporting is honestly unavailable: the Lead model
//     carries no campaignId / AcquisitionCampaign reference.
// Every read is tenant-scoped through an actor (owner userId, or the
// actor's org for shared workspace leads — the same rule as
// canUserAccessLead). Reads are NOT audited (house convention: only
// state changes audit; this service performs none).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary & bounds ────────────────────────────────────────────

/** Sources recorded on LeadStageHistory rows (schema default: 'manual'). */
export const STAGE_HISTORY_SOURCES = [
  'manual',
  'workflow',
  'reply',
  'meeting',
  'api',
  'autopilot',
] as const;
export type StageHistorySource = (typeof STAGE_HISTORY_SOURCES)[number];

/** Max rows returned per source for one lead's history. */
export const LEAD_HISTORY_MAX_ROWS = 500;
/** Max leads scanned when aggregating the pipeline history report. */
export const PIPELINE_REPORT_MAX_LEADS = 500;
/** Max LeadStageHistory rows scanned for the pipeline report. */
export const PIPELINE_REPORT_MAX_HISTORY_ROWS = 500;
/** Max LeadActivity stage_change rows scanned for the pipeline report. */
export const PIPELINE_REPORT_MAX_ACTIVITY_ROWS = 500;
/** Report range bounds (?days=…). Default: 30 days back from now. */
export const PIPELINE_HISTORY_DEFAULT_RANGE_DAYS = 30;
export const PIPELINE_HISTORY_MIN_RANGE_DAYS = 1;
export const PIPELINE_HISTORY_MAX_RANGE_DAYS = 365;
/**
 * A stage move writes the LeadActivity entry and the LeadStageHistory
 * row a few milliseconds apart. When both sources describe the same
 * transition (same lead, same from/to, timestamps within this window),
 * the LeadStageHistory row wins and the activity entry is treated as a
 * duplicate of the same event — not as an extra transition.
 */
export const STAGE_HISTORY_DEDUPE_WINDOW_MS = 120_000;
/** Source label used for transitions derived from legacy LeadActivity
 *  entries (which never recorded a caller context). */
export const LEGACY_ACTIVITY_SOURCE = 'unknown';
/** Stages with fewer than 3 samples report avgDaysInStage / timeToClose = null. */
export const STAGE_DAYS_MIN_SAMPLES = 3;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// ── Types ──────────────────────────────────────────────────────────

export type CrmHistoryResultCode = 'validation' | 'not_found';

export type CrmHistoryResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: CrmHistoryResultCode };

/**
 * Tenant actor — matches the CRM route convention (user.id + user.orgId
 * from withAuth). Access rule is the app-wide lead rule (owner OR same
 * non-null org), identical to canUserAccessLead.
 */
export interface CrmHistoryActor {
  userId: string;
  orgId?: string | null;
}

export interface StageHistoryEntry {
  id: string;
  leadId: string;
  orgId: string | null;
  fromStage: string | null;
  toStage: string;
  changedBy: string;
  source: string;
  changedAt: Date;
  /** Which table the entry was read from. */
  origin: 'lead_stage_history' | 'lead_activity';
}

export interface ActivityStageChangeEntry {
  id: string;
  leadId: string;
  fromStage: string | null;
  toStage: string;
  changedBy: string | null;
  changedAt: Date;
  description: string;
}

export interface PipelineStageReportRow {
  stage: string;
  entered: number;
  exited: number;
  currentCount: number;
  /** Null when no dwell-time samples exist — never a fabricated 0. */
  avgDaysInStage: number | null;
  avgDaysSampleCount: number;
}

export interface PipelineTransitionRow {
  from: string | null;
  to: string;
  count: number;
}

export interface PipelineOwnerRow {
  ownerId: string | null;
  ownerName: string | null;
  transitions: number;
}

export interface PipelineHistoryReport {
  range: { days: number; from: string; to: string };
  stages: PipelineStageReportRow[];
  transitions: PipelineTransitionRow[];
  sources: Array<{ source: string; count: number }>;
  byOwner: PipelineOwnerRow[];
  byCampaign: Array<never>;
  byCampaignNote: string;
  coverageNote: string;
  sourcesNote: string;
  bounds: {
    maxLeads: number;
    leadsScanned: number;
    leadsTruncated: boolean;
    maxHistoryRows: number;
    historyRowsScanned: number;
    historyRowsTruncated: boolean;
    maxActivityRows: number;
    activityRowsScanned: number;
    activityRowsTruncated: boolean;
  };
}

// ── Internal helpers ────────────────────────────────────────────────

function roundDays(value: number): number {
  return Math.round((value / MS_PER_DAY) * 100) / 100;
}

/** Best-effort parse of LeadActivity stage_change metadata. */
function parseStageChangeMetadata(
  metadata: string | null | undefined
): { fromStage: string | null; toStage: string; changedBy: string | null } | null {
  if (!metadata) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    // The canonical writer (pipeline-service) stores {fromStage, toStage,
    // changedBy}. Tolerate a missing fromStage (null = unknown origin).
    const fromStage =
      typeof record.fromStage === 'string' ? record.fromStage : null;
    const toStage = typeof record.toStage === 'string' ? record.toStage : null;
    if (!toStage) return null;
    const changedBy = typeof record.changedBy === 'string' ? record.changedBy : null;
    return { fromStage, toStage, changedBy };
  } catch {
    return null;
  }
}

/** Tenant guard: the lead must be owned by the actor or share the actor's org. */
async function findAccessibleLeadId(
  leadId: string,
  actor: CrmHistoryActor
): Promise<string | null> {
  if (!leadId) return null;
  const where = actor.orgId
    ? { id: leadId, OR: [{ userId: actor.userId }, { orgId: actor.orgId }] }
    : { id: leadId, userId: actor.userId };
  const lead = await db.lead.findFirst({ where, select: { id: true } });
  return lead?.id ?? null;
}

/** Scope where-clause for leads visible to the actor (report aggregation). */
function leadScopeWhere(actor: CrmHistoryActor): Record<string, unknown> {
  return actor.orgId
    ? { OR: [{ userId: actor.userId }, { orgId: actor.orgId }] }
    : { userId: actor.userId };
}

function sanitizeSource(source: string | null | undefined): StageHistorySource {
  if (source && (STAGE_HISTORY_SOURCES as readonly string[]).includes(source)) {
    return source as StageHistorySource;
  }
  return 'manual';
}

// ── Writer (pipeline hook) ───────────────────────────────────────────

/**
 * Record one stage transition in the queryable per-lead history.
 *
 * Best-effort and idempotent-safe:
 *  • NEVER throws — the caller (the moveLeadToStage hook) treats history
 *    as a secondary journal; a failure must not break the stage move
 *    (the LeadActivity entry remains the fallback record).
 *  • Append-only — moveLeadToStage only invokes it for REAL transitions
 *    (the idempotent same-stage path returns before this runs), so
 *    replaying a move converges without duplicating history rows.
 */
export async function recordStageHistory(input: {
  leadId: string;
  orgId?: string | null;
  fromStage: string | null;
  toStage: string;
  changedBy: string;
  source?: string | null;
}): Promise<void> {
  if (!input.leadId || !input.toStage || !input.changedBy) return;
  try {
    await db.leadStageHistory.create({
      data: {
        leadId: input.leadId,
        orgId: input.orgId ?? null,
        fromStage: input.fromStage ?? null,
        toStage: input.toStage,
        changedBy: input.changedBy,
        source: sanitizeSource(input.source),
      },
    });
  } catch {
    /* best-effort: never break the stage move */
  }
}

// ── Per-lead reads ──────────────────────────────────────────────────

/**
 * Append-only ordered stage history for one lead.
 *
 * LeadStageHistory is authoritative once populated. Pre-deployment
 * transitions survive through LeadActivity stage_change entries: every
 * activity entry OLDER than the lead's earliest LeadStageHistory row is
 * merged in (marked origin 'lead_activity'), so history covers the
 * lead's full recorded life without inventing a backfill. Activity
 * entries that duplicate a LeadStageHistory row (same from/to within
 * the dedupe window — both are written by the same stage move) are
 * dropped so the transition is counted exactly once.
 */
export async function getLeadStageHistory(input: {
  leadId: string;
  actor: CrmHistoryActor;
}): Promise<
  CrmHistoryResult<{
    leadId: string;
    history: StageHistoryEntry[];
    sources: string[];
    coverageNote: string;
  }>
> {
  const leadId = await findAccessibleLeadId(input.leadId, input.actor);
  if (!leadId) {
    return { ok: false, error: 'Lead not found in your workspace.', code: 'not_found' };
  }

  const [historyRows, activityRows] = await Promise.all([
    db.leadStageHistory.findMany({
      where: { leadId },
      orderBy: [{ changedAt: 'asc' }, { id: 'asc' }],
      take: LEAD_HISTORY_MAX_ROWS,
    }),
    db.leadActivity.findMany({
      where: { leadId, type: 'stage_change' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: LEAD_HISTORY_MAX_ROWS,
    }),
  ]);

  const history: StageHistoryEntry[] = historyRows.map((row) => ({
    id: row.id,
    leadId: row.leadId,
    orgId: row.orgId ?? null,
    fromStage: row.fromStage ?? null,
    toStage: row.toStage,
    changedBy: row.changedBy,
    source: row.source,
    changedAt: row.changedAt,
    origin: 'lead_stage_history' as const,
  }));

  // Pre-deployment coverage: activity entries strictly older than the
  // earliest history row (minus the dedupe window, which absorbs the
  // twin write the current stage move performs).
  const earliestHistoryAt = historyRows.length
    ? historyRows.reduce(
        (min, row) => (row.changedAt < min ? row.changedAt : min),
        historyRows[0].changedAt
      )
    : null;
  const cutoff =
    earliestHistoryAt === null
      ? null
      : new Date(earliestHistoryAt.getTime() - STAGE_HISTORY_DEDUPE_WINDOW_MS);

  for (const activity of activityRows) {
    const parsed = parseStageChangeMetadata(activity.metadata);
    if (!parsed) continue;
    if (cutoff && activity.createdAt >= cutoff) continue; // duplicate / post-deployment
    history.push({
      id: activity.id,
      leadId: activity.leadId,
      orgId: null,
      fromStage: parsed.fromStage,
      toStage: parsed.toStage,
      changedBy: parsed.changedBy ?? 'unknown',
      source: LEGACY_ACTIVITY_SOURCE,
      changedAt: activity.createdAt,
      origin: 'lead_activity' as const,
    });
  }

  history.sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime());

  const sources: string[] = [];
  if (history.some((entry) => entry.origin === 'lead_stage_history')) {
    sources.push('lead_stage_history');
  }
  if (history.some((entry) => entry.origin === 'lead_activity')) {
    sources.push('lead_activity');
  }

  return {
    ok: true,
    leadId,
    history,
    sources,
    coverageNote:
      'stage history is recorded from this version forward; earlier transitions exist as LeadActivity entries only',
  };
}

/**
 * Raw LeadActivity stage_change entries for one lead — the pre-
 * deployment timeline, readable on its own so earlier transitions
 * remain visible even after LeadStageHistory becomes authoritative.
 */
export async function getLeadActivityHistory(input: {
  leadId: string;
  actor: CrmHistoryActor;
}): Promise<
  CrmHistoryResult<{
    leadId: string;
    entries: ActivityStageChangeEntry[];
    sources: string[];
    coverageNote: string;
  }>
> {
  const leadId = await findAccessibleLeadId(input.leadId, input.actor);
  if (!leadId) {
    return { ok: false, error: 'Lead not found in your workspace.', code: 'not_found' };
  }

  const activityRows = await db.leadActivity.findMany({
    where: { leadId, type: 'stage_change' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: LEAD_HISTORY_MAX_ROWS,
  });

  const entries: ActivityStageChangeEntry[] = [];
  for (const activity of activityRows) {
    const parsed = parseStageChangeMetadata(activity.metadata);
    if (!parsed) continue;
    entries.push({
      id: activity.id,
      leadId: activity.leadId,
      fromStage: parsed.fromStage,
      toStage: parsed.toStage,
      changedBy: parsed.changedBy,
      changedAt: activity.createdAt,
      description: activity.description,
    });
  }

  return {
    ok: true,
    leadId,
    entries,
    sources: ['lead_activity'],
    coverageNote:
      'entries are read from LeadActivity stage_change records and include transitions that predate the stage-history table',
  };
}

// ── Pipeline history report ─────────────────────────────────────────

/**
 * Tenant-scoped pipeline auditability & reporting over the merged stage
 * history (LeadStageHistory authoritative + LeadActivity coverage):
 * per-stage {entered, exited, currentCount, avgDaysInStage}, the
 * from→to transition counts, the top sources, by-owner (lead owner)
 * grouping and an honest by-campaign unavailability note.
 */
export async function getPipelineHistoryReport(input: {
  actor: CrmHistoryActor;
  range?: { days?: number };
}): Promise<CrmHistoryResult<{ report: PipelineHistoryReport }>> {
  if (!input.actor?.userId) {
    return { ok: false, error: 'actor.userId is required.', code: 'validation' };
  }

  const days =
    input.range?.days === undefined || input.range?.days === null
      ? PIPELINE_HISTORY_DEFAULT_RANGE_DAYS
      : input.range.days;
  if (
    !Number.isInteger(days) ||
    days < PIPELINE_HISTORY_MIN_RANGE_DAYS ||
    days > PIPELINE_HISTORY_MAX_RANGE_DAYS
  ) {
    return {
      ok: false,
      error: `days must be an integer between ${PIPELINE_HISTORY_MIN_RANGE_DAYS} and ${PIPELINE_HISTORY_MAX_RANGE_DAYS}.`,
      code: 'validation',
    };
  }

  const to = new Date();
  const from = new Date(to.getTime() - days * MS_PER_DAY);

  // 1) Leads in scope (bounded — most recent first).
  const leads = await db.lead.findMany({
    where: { ...leadScopeWhere(input.actor), isActive: true },
    select: { id: true, userId: true, stage: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: PIPELINE_REPORT_MAX_LEADS,
  });
  const leadById = new Map(leads.map((lead) => [lead.id, lead]));
  const leadIds = leads.map((lead) => lead.id);

  // 2) Stage history rows in range (bounded).
  const historyRows = leadIds.length
    ? await db.leadStageHistory.findMany({
        where: { leadId: { in: leadIds }, changedAt: { gte: from, lte: to } },
        orderBy: [{ changedAt: 'asc' }, { id: 'asc' }],
        take: PIPELINE_REPORT_MAX_HISTORY_ROWS,
      })
    : [];

  // 3) LeadActivity coverage in range (bounded).
  const activityRows = leadIds.length
    ? await db.leadActivity.findMany({
        where: { leadId: { in: leadIds }, type: 'stage_change', createdAt: { gte: from, lte: to } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: PIPELINE_REPORT_MAX_ACTIVITY_ROWS,
      })
    : [];

  // 4) Merge into per-lead timelines. Per lead: LeadStageHistory is
  //    authoritative; LeadActivity entries only cover the gap BEFORE
  //    the lead's earliest history row (dedupe window absorbs the twin
  //    write a stage move performs today).
  interface TimelineEntry {
    fromStage: string | null;
    toStage: string;
    at: Date;
    source: string;
  }
  const timelines = new Map<string, TimelineEntry[]>();
  for (const row of historyRows) {
    if (!timelines.has(row.leadId)) timelines.set(row.leadId, []);
    timelines.get(row.leadId)!.push({
      fromStage: row.fromStage ?? null,
      toStage: row.toStage,
      at: row.changedAt,
      source: row.source,
    });
  }
  for (const lead of leadIds) {
    if (!timelines.has(lead)) timelines.set(lead, []);
  }
  const earliestHistoryByLead = new Map<string, number>();
  for (const row of historyRows) {
    const ts = row.changedAt.getTime();
    const current = earliestHistoryByLead.get(row.leadId);
    if (current === undefined || ts < current) earliestHistoryByLead.set(row.leadId, ts);
  }
  for (const activity of activityRows) {
    const parsed = parseStageChangeMetadata(activity.metadata);
    if (!parsed) continue;
    const cutoff = earliestHistoryByLead.get(activity.leadId);
    if (cutoff !== undefined && activity.createdAt.getTime() >= cutoff - STAGE_HISTORY_DEDUPE_WINDOW_MS) {
      continue; // duplicates the authoritative history row (or newer)
    }
    timelines.get(activity.leadId)?.push({
      fromStage: parsed.fromStage,
      toStage: parsed.toStage,
      at: activity.createdAt,
      source: LEGACY_ACTIVITY_SOURCE,
    });
  }
  for (const timeline of timelines.values()) {
    timeline.sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  // 5) Aggregations.
  const enteredByStage = new Map<string, number>();
  const exitedByStage = new Map<string, number>();
  const transitionCounts = new Map<string, number>();
  const sourceCounts = new Map<string, number>();
  const transitionsByOwner = new Map<string | null, number>();
  const samplesByStage = new Map<string, number[]>();
  const stageNames = new Set<string>();

  for (const lead of leads) {
    stageNames.add(lead.stage);
  }

  for (const [leadId, timeline] of timelines) {
    if (timeline.length === 0) continue;
    const lead = leadById.get(leadId);
    const ownerId = lead ? (lead.userId ?? null) : null;
    let ownerTransitions = 0;

    for (const entry of timeline) {
      enteredByStage.set(entry.toStage, (enteredByStage.get(entry.toStage) ?? 0) + 1);
      if (entry.fromStage) {
        exitedByStage.set(entry.fromStage, (exitedByStage.get(entry.fromStage) ?? 0) + 1);
        stageNames.add(entry.fromStage);
      }
      stageNames.add(entry.toStage);
      const key = `${entry.fromStage ?? '(initial)'}→${entry.toStage}`;
      transitionCounts.set(key, (transitionCounts.get(key) ?? 0) + 1);
      sourceCounts.set(entry.source, (sourceCounts.get(entry.source) ?? 0) + 1);
      ownerTransitions += 1;
    }
    if (ownerTransitions > 0) {
      transitionsByOwner.set(ownerId, (transitionsByOwner.get(ownerId) ?? 0) + ownerTransitions);
    }

    // Dwell-time samples: (a) baseline — the lead's creation to its
    // first recorded transition measures the first stage; (b) every
    // pair of coherent consecutive transitions measures the stage in
    // between. Incoherent pairs (gap in history) are skipped, not guessed.
    if (lead) {
      const first = timeline[0];
      const leadCreated = new Date(lead.createdAt).getTime();
      if (first.fromStage && first.at.getTime() > leadCreated) {
        const samples = samplesByStage.get(first.fromStage) ?? [];
        samples.push(first.at.getTime() - leadCreated);
        samplesByStage.set(first.fromStage, samples);
      }
    }
    for (let i = 0; i + 1 < timeline.length; i += 1) {
      if (timeline[i + 1].fromStage !== timeline[i].toStage) continue;
      const samples = samplesByStage.get(timeline[i].toStage) ?? [];
      samples.push(timeline[i + 1].at.getTime() - timeline[i].at.getTime());
      samplesByStage.set(timeline[i].toStage, samples);
    }
  }

  const currentCountByStage = new Map<string, number>();
  for (const lead of leads) {
    currentCountByStage.set(lead.stage, (currentCountByStage.get(lead.stage) ?? 0) + 1);
  }

  const stages: PipelineStageReportRow[] = Array.from(stageNames)
    .sort((a, b) => a.localeCompare(b))
    .map((stage) => {
      const samples = samplesByStage.get(stage) ?? [];
      const avgDaysInStage =
        samples.length >= STAGE_DAYS_MIN_SAMPLES
          ? roundDays(samples.reduce((sum, ms) => sum + ms, 0) / samples.length)
          : null;
      return {
        stage,
        entered: enteredByStage.get(stage) ?? 0,
        exited: exitedByStage.get(stage) ?? 0,
        currentCount: currentCountByStage.get(stage) ?? 0,
        avgDaysInStage,
        avgDaysSampleCount: samples.length,
      };
    });

  const transitions: PipelineTransitionRow[] = Array.from(transitionCounts.entries())
    .map(([key, count]) => {
      const [from, to] = key.split('→');
      return { from: from === '(initial)' ? null : from, to, count };
    })
    .sort((a, b) => b.count - a.count || `${a.from ?? ''}→${a.to}`.localeCompare(`${b.from ?? ''}→${b.to}`));

  const sources = Array.from(sourceCounts.entries())
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));

  // By-team: group transitions by the lead's owner (Lead.userId) and
  // resolve a display name via db.user.findUnique.
  const byOwner: PipelineOwnerRow[] = [];
  for (const [ownerId, transitions_] of Array.from(transitionsByOwner.entries()).sort(
    (a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))
  )) {
    let ownerName: string | null = null;
    if (ownerId) {
      try {
        const user = await db.user.findUnique({
          where: { id: ownerId },
          select: { name: true, email: true },
        });
        ownerName = user ? (user.name || user.email || null) : null;
      } catch {
        ownerName = null; // name resolution is best-effort
      }
    }
    byOwner.push({ ownerId, ownerName, transitions: transitions_ });
  }

  return {
    ok: true,
    report: {
      range: { days, from: from.toISOString(), to: to.toISOString() },
      stages,
      transitions,
      sources,
      byOwner,
      // The Lead model carries no campaignId / AcquisitionCampaign
      // reference, so transitions cannot be grouped by campaign.
      byCampaign: [],
      byCampaignNote:
        'leads do not reference campaigns in the current schema — by-campaign reporting is unavailable',
      coverageNote:
        'stage history is recorded from this version forward; earlier transitions exist as LeadActivity entries only',
      sourcesNote: `sources are recorded on stage-history rows from this version forward; transitions derived from legacy LeadActivity entries are counted under '${LEGACY_ACTIVITY_SOURCE}'`,
      bounds: {
        maxLeads: PIPELINE_REPORT_MAX_LEADS,
        leadsScanned: leads.length,
        leadsTruncated: leads.length >= PIPELINE_REPORT_MAX_LEADS,
        maxHistoryRows: PIPELINE_REPORT_MAX_HISTORY_ROWS,
        historyRowsScanned: historyRows.length,
        historyRowsTruncated: historyRows.length >= PIPELINE_REPORT_MAX_HISTORY_ROWS,
        maxActivityRows: PIPELINE_REPORT_MAX_ACTIVITY_ROWS,
        activityRowsScanned: activityRows.length,
        activityRowsTruncated: activityRows.length >= PIPELINE_REPORT_MAX_ACTIVITY_ROWS,
      },
    },
  };
}
