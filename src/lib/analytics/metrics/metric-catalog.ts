// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Metric Catalog (NEW-06, issue #212)
//
// SINGLE SOURCE OF TRUTH for every operational / commercial metric
// AcquisitionOS reports. Each entry documents:
//   - the EXACT formula implemented by
//     src/lib/analytics/metrics/metrics-computation.ts (no hand-waving),
//   - the real Prisma models + fields it reads (every model referenced
//     here exists in prisma/schema.prisma — verified against the schema),
//   - how duplicate events are deduplicated,
//   - whether the value is OBSERVED (a directly observed count) or
//     DERIVED (a ratio / sum / aggregate — labeled as such everywhere),
//   - which filters apply (date range, tenant scope, channel).
//
// HONESTY CONTRACT (NEW-06):
//   - NEVER invent customer counts, revenue, conversion rates or
//     predictive accuracy. A metric that cannot be computed from real
//     queryable data is declared `available: false` with a reason —
//     it is never fabricated.
//   - Ratios/sums are marked observed=false ("DERIVED") in every report
//     and export so nobody mistakes them for raw observations.
//
// TENANT SCOPING CONVENTIONS (matching src/lib/analytics-engine.ts):
//   - Models with both userId and orgId columns (Lead, LeadActivity,
//     Communication, Deal, Meeting, OutreachSequence) use the workspace
//     scope `OR: [{ userId }, ...(orgId ? [{ orgId }] : [])]` when an
//     orgId is supplied, i.e. the caller's own rows plus their
//     workspace's rows.
//   - Models that only carry userId (ResearchJob, OutreachMessage,
//     CreditsLedger, AiUsageEvent, AiCostRecord, AutopilotRun,
//     AgentApproval, EmailBounce) are scoped to userId only — this is
//     documented per metric in `scope`.
// ═══════════════════════════════════════════════════════════════════

export type MetricCategory =
  | 'discovery'
  | 'research'
  | 'gaps'
  | 'scoring'
  | 'outreach'
  | 'email'
  | 'replies'
  | 'meetings'
  | 'pipeline'
  | 'team_activity'
  | 'credits'
  | 'autopilot'
  | 'providers'
  | 'data_quality';

export type MetricUnit =
  | 'count'
  | 'rate'
  | 'currency'
  | 'credits'
  | 'distribution';

export type MetricScope = 'user_and_org' | 'user_only';

export interface MetricFilters {
  /** Window filtering is applied (field documented per metric). */
  dateRange: boolean;
  /** Tenant scope semantics for the underlying model(s). */
  scope: MetricScope;
  /** A channel filter (email|whatsapp|linkedin|instagram) is applicable. */
  channel: boolean;
}

export interface MetricDefinition {
  /** Stable snake_case identifier (part of the public API surface). */
  id: string;
  label: string;
  /** Plain-English explanation of what this number means. */
  description: string;
  category: MetricCategory;
  /** The exact formula implemented in metrics-computation.ts. */
  formula: string;
  /** Real Prisma models / fields this metric reads. */
  sources: string[];
  /** How duplicate events are deduplicated. */
  dedupKey: string;
  /**
   * true ONLY when the value is a directly observed count of real
   * records. Ratios, sums and other aggregates are false (DERIVED).
   */
  observed: boolean;
  unit: MetricUnit;
  filters: MetricFilters;
  /** false when the metric cannot honestly be computed from real data. */
  available: boolean;
  /** Honest reason when available === false. */
  unavailableReason?: string;
}

// Status vocabulary shared with the outreach pipeline. A message that
// reached any of these states was released past draft/approval_required
// into the send pipeline ("approved" for outreach approval metrics).
export const OUTREACH_SEND_PIPELINE_STATUSES = [
  'queued',
  'sending',
  'provider_accepted',
  'sent',
  'delivered',
  'opened',
  'replied',
  'bounced',
  'failed',
  'rate_limited',
  'retrying',
] as const;

/** Statuses that count as an email actually having been sent
 *  (matches src/lib/email-analytics-service.ts conventions). */
export const EMAIL_SENT_STATUSES = ['sent', 'delivered', 'opened', 'replied', 'bounced'] as const;

/** Deal status vocabularies (matching src/lib/admin/crm/crm-overview-service.ts). */
export const DEAL_WON_STATUSES = ['won', 'closed_won', 'closed-won', 'completed', 'done'] as const;
export const DEAL_LOST_STATUSES = ['lost', 'closed_lost', 'closed-lost', 'cancelled', 'canceled', 'failed'] as const;

/** Reply score histogram buckets (Lead.replyScore is 0-100). */
export const SCORE_DISTRIBUTION_BUCKETS = [
  { id: '0_20', label: '0-20', min: 0, max: 20 },
  { id: '21_40', label: '21-40', min: 21, max: 40 },
  { id: '41_60', label: '41-60', min: 41, max: 60 },
  { id: '61_80', label: '61-80', min: 61, max: 80 },
  { id: '81_100', label: '81-100', min: 81, max: 100 },
] as const;

export const METRIC_CATALOG: MetricDefinition[] = [
  // ── Discovery ─────────────────────────────────────────────────────
  {
    id: 'discovery_volume_by_source',
    label: 'Discovery volume by source',
    description:
      'Number of leads created in the window, grouped by the source recorded on the lead (Lead.source, e.g. auto_discovery or an imported source).',
    category: 'discovery',
    formula:
      "COUNT(Lead) grouped by Lead.source WHERE scope AND Lead.createdAt BETWEEN from AND to (db.lead.groupBy({ by: ['source'], _count: { _all: true } }))",
    sources: ['Lead.source', 'Lead.createdAt', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id); each lead counted exactly once.',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'discovery_leads_created',
    label: 'Leads created',
    description: 'Total number of leads created in the window within the caller scope.',
    category: 'discovery',
    formula: 'COUNT(Lead) WHERE scope AND Lead.createdAt BETWEEN from AND to (db.lead.count)',
    sources: ['Lead.createdAt', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Research ──────────────────────────────────────────────────────
  {
    id: 'research_completion_rate',
    label: 'Research completion rate',
    description:
      'Share of batch research jobs created in the window that completed. Derived value, not an observation.',
    category: 'research',
    formula:
      "COUNT(ResearchJob WHERE status='completed' AND ResearchJob.userId=userId AND createdAt BETWEEN from AND to) / COUNT(ResearchJob WHERE ResearchJob.userId=userId AND createdAt BETWEEN from AND to). null when the denominator is 0.",
    sources: ['ResearchJob.status', 'ResearchJob.createdAt', 'ResearchJob.userId'],
    dedupKey: 'Per research job row (unique ResearchJob.id).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'research_failure_rate',
    label: 'Research failure rate',
    description:
      'Share of batch research jobs created in the window that failed. Derived value, not an observation.',
    category: 'research',
    formula:
      "COUNT(ResearchJob WHERE status='failed' AND ResearchJob.userId=userId AND createdAt BETWEEN from AND to) / COUNT(ResearchJob WHERE ResearchJob.userId=userId AND createdAt BETWEEN from AND to). null when the denominator is 0.",
    sources: ['ResearchJob.status', 'ResearchJob.createdAt', 'ResearchJob.userId'],
    dedupKey: 'Per research job row (unique ResearchJob.id).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },

  // ── Gap analysis ──────────────────────────────────────────────────
  {
    id: 'gaps_identified_total',
    label: 'Gaps identified (total)',
    description:
      'Sum of gap counts recorded by completed gap analyses. Reads the gapCount recorded in each gap_analysis_completed activity event.',
    category: 'gaps',
    formula:
      "SUM(JSON.parse(LeadActivity.metadata).gapCount) over LeadActivity WHERE type='gap_analysis_completed' AND scope AND createdAt BETWEEN from AND to",
    sources: ['LeadActivity.type', 'LeadActivity.metadata', 'LeadActivity.createdAt', 'LeadActivity.userId', 'LeadActivity.orgId'],
    dedupKey:
      "Per gap_analysis_completed activity row (unique LeadActivity.id); the gap-analysis service also writes at most one such row per lead before skipping re-analysis.",
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'avg_gaps_per_analyzed_lead',
    label: 'Average gaps per analyzed lead',
    description:
      'Average number of gaps found per lead that received a gap analysis in the window. Derived value, not an observation.',
    category: 'gaps',
    formula:
      "SUM(JSON.parse(LeadActivity.metadata).gapCount) / COUNT(DISTINCT LeadActivity.leadId) over LeadActivity WHERE type='gap_analysis_completed' AND scope AND createdAt BETWEEN from AND to. null when no lead was analyzed.",
    sources: ['LeadActivity.type', 'LeadActivity.metadata', 'LeadActivity.leadId', 'LeadActivity.createdAt'],
    dedupKey:
      "Distinct leadId among gap_analysis_completed activities; activity rows deduplicated by unique LeadActivity.id first.",
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Scoring ───────────────────────────────────────────────────────
  {
    id: 'score_distribution_buckets',
    label: 'Score distribution (reply score buckets)',
    description:
      'Histogram of lead reply scores (Lead.replyScore, 0-100) for leads created in the window, in five buckets: 0-20, 21-40, 41-60, 61-80, 81-100.',
    category: 'scoring',
    formula:
      'COUNT(Lead) grouped into buckets by Lead.replyScore WHERE scope AND Lead.createdAt BETWEEN from AND to (groupBy replyScore, bucketed in code)',
    sources: ['Lead.replyScore', 'Lead.createdAt', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id).',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Outreach ──────────────────────────────────────────────────────
  {
    id: 'outreach_drafts_created',
    label: 'Outreach drafts created',
    description:
      'Number of outreach messages created in the window (every OutreachMessage row starts as a draft).',
    category: 'outreach',
    formula:
      'COUNT(OutreachMessage) WHERE OutreachMessage.userId=userId AND createdAt BETWEEN from AND to AND (channel=filter when provided)',
    sources: ['OutreachMessage.userId', 'OutreachMessage.createdAt', 'OutreachMessage.channel'],
    dedupKey:
      'Per message row (unique OutreachMessage.id); OutreachMessage.providerMessageId is @unique so provider echoes cannot duplicate rows.',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: true },
    available: true,
  },
  {
    id: 'outreach_approved',
    label: 'Outreach approved (released to send pipeline)',
    description:
      'Outreach messages created in the window whose status moved past draft/approval_required into the send pipeline (queued, sending, provider_accepted, sent, delivered, opened, replied, bounced, failed, rate_limited, retrying).',
    category: 'outreach',
    formula:
      'COUNT(OutreachMessage) WHERE userId=userId AND createdAt BETWEEN from AND to AND status IN (OUTREACH_SEND_PIPELINE_STATUSES)',
    sources: ['OutreachMessage.status', 'OutreachMessage.createdAt', 'OutreachMessage.userId'],
    dedupKey:
      'Per message row (unique OutreachMessage.id); providerMessageId @unique prevents provider echo duplicates.',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: true },
    available: true,
  },
  {
    id: 'outreach_approval_rate',
    label: 'Outreach approval rate',
    description:
      'Share of outreach drafts created in the window that were approved into the send pipeline. Derived value, not an observation.',
    category: 'outreach',
    formula: 'outreach_approved / outreach_drafts_created (same window/scope). null when outreach_drafts_created is 0.',
    sources: ['OutreachMessage.status', 'OutreachMessage.createdAt', 'OutreachMessage.userId'],
    dedupKey:
      'Inherits the dedup keys of its inputs (per OutreachMessage row; providerMessageId @unique).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_only', channel: true },
    available: true,
  },

  // ── Email ─────────────────────────────────────────────────────────
  {
    id: 'emails_sent',
    label: 'Emails sent',
    description:
      'Email-channel outreach messages actually sent in the window (sent, delivered, opened, replied or bounced — the same convention as email-analytics-service.ts). Window applies to the real send timestamp (sentAt).',
    category: 'email',
    formula:
      "COUNT(OutreachMessage) WHERE userId=userId AND channel='email' AND status IN (EMAIL_SENT_STATUSES) AND sentAt BETWEEN from AND to",
    sources: ['OutreachMessage.channel', 'OutreachMessage.status', 'OutreachMessage.sentAt', 'OutreachMessage.userId'],
    dedupKey:
      'Per message row (unique OutreachMessage.id); providerMessageId @unique — a provider echo cannot create a second row.',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'email_bounce_rate',
    label: 'Hard bounce rate',
    description:
      'Hard bounces recorded in the window divided by emails sent in the same window. Derived value, not an observation. Bounces are counted from EmailBounce events (bounceType=hard), sends from the emails_sent metric.',
    category: 'email',
    formula:
      "hard_bounces / emails_sent WHERE both in window. hard_bounces = COUNT(EmailBounce WHERE userId=userId AND bounceType='hard' AND createdAt BETWEEN from AND to). null when emails_sent is 0.",
    sources: ['EmailBounce.bounceType', 'EmailBounce.createdAt', 'EmailBounce.userId', 'OutreachMessage.status', 'OutreachMessage.sentAt'],
    dedupKey:
      'Bounces per EmailBounce row (unique EmailBounce.id); sends per OutreachMessage row (providerMessageId @unique).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'hard_bounces',
    label: 'Hard bounces',
    description: 'Number of hard bounce events recorded in the window (EmailBounce rows with bounceType=hard).',
    category: 'email',
    formula:
      "COUNT(EmailBounce) WHERE userId=userId AND bounceType='hard' AND createdAt BETWEEN from AND to (db.emailBounce.count)",
    sources: ['EmailBounce.bounceType', 'EmailBounce.createdAt', 'EmailBounce.userId'],
    dedupKey: 'Per bounce event row (unique EmailBounce.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'sender_reputation',
    label: 'Sender reputation',
    description: 'NOT AVAILABLE — no honest data source exists.',
    category: 'email',
    formula: 'Not computed.',
    sources: [],
    dedupKey: 'Not applicable.',
    observed: false,
    unit: 'count',
    filters: { dateRange: false, scope: 'user_only', channel: false },
    available: false,
    unavailableReason:
      'AcquisitionOS has no sender-reputation feed: no connected provider exposes reputation scores, and mailbox-provider reputation is not queryable via DNS or any integrated API. Inventing a reputation number would violate the NEW-06 honesty contract. Deliverability visibility is limited to SPF/DKIM/DMARC record lookups (sender-domain-auth-service) and recorded bounce/complaint events.',
  },
  {
    id: 'email_warmup_progress',
    label: 'Mailbox warmup progress',
    description: 'NOT AVAILABLE — warmup is not implemented.',
    category: 'email',
    formula: 'Not computed.',
    sources: [],
    dedupKey: 'Not applicable.',
    observed: false,
    unit: 'count',
    filters: { dateRange: false, scope: 'user_only', channel: false },
    available: false,
    unavailableReason:
      "Mailbox warmup is NOT implemented in AcquisitionOS: warmup exchanges require an authorized provider contract (sending to seeded warmup inboxes on the user's behalf) that no integrated provider offers. No warmup data exists and none is invented. See sender-domain-auth-service.ts and campaign-health-service.ts for the deliverability visibility that IS available.",
  },

  // ── Replies ───────────────────────────────────────────────────────
  {
    id: 'reply_rate',
    label: 'Reply rate',
    description:
      'Replies divided by emails sent, over the same send cohort (emails sent in the window). Derived value, not an observation.',
    category: 'replies',
    formula:
      "COUNT(OutreachMessage WHERE userId=userId AND channel='email' AND status='replied' AND sentAt BETWEEN from AND to) / emails_sent. null when emails_sent is 0.",
    sources: ['OutreachMessage.status', 'OutreachMessage.channel', 'OutreachMessage.sentAt', 'OutreachMessage.userId'],
    dedupKey:
      'Per message row (unique OutreachMessage.id); providerMessageId @unique prevents provider echo duplicates.',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'replies_by_classification',
    label: 'Replies by classification',
    description:
      'Count of classified replies grouped by the intent recorded by the reply-intelligence service (interested, not_interested, meeting_request, pricing_question, objection, information_request, negotiation, unsubscribe_request, out_of_office).',
    category: 'replies',
    formula:
      "COUNT(LeadActivity) grouped by JSON.parse(LeadActivity.metadata).intent WHERE type='reply_classified' AND scope AND createdAt BETWEEN from AND to",
    sources: ['LeadActivity.type', 'LeadActivity.metadata', 'LeadActivity.createdAt', 'LeadActivity.userId', 'LeadActivity.orgId'],
    dedupKey: 'Per reply_classified activity row (unique LeadActivity.id); rows deduplicated by id before grouping.',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Meetings ──────────────────────────────────────────────────────
  {
    id: 'meeting_conversion_rate',
    label: 'Meeting conversion rate (held / scheduled)',
    description:
      'Meetings held divided by meetings that reached a scheduled state. Derived value, not an observation.',
    category: 'meetings',
    formula:
      "COUNT(Meeting WHERE status='completed') / COUNT(Meeting WHERE status IN ('scheduled','confirmed','rescheduled','completed','cancelled')) — both scoped and windowed on Meeting.createdAt BETWEEN from AND to. pending_approval meetings (never scheduled) are excluded from both parts. null when the denominator is 0.",
    sources: ['Meeting.status', 'Meeting.createdAt', 'Meeting.userId', 'Meeting.orgId'],
    dedupKey: 'Per meeting row (unique Meeting.id).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Pipeline ──────────────────────────────────────────────────────
  {
    id: 'pipeline_stage_counts',
    label: 'Pipeline stage counts',
    description:
      'Number of leads created in the window grouped by their current pipeline stage (Lead.stage).',
    category: 'pipeline',
    formula:
      "COUNT(Lead) grouped by Lead.stage WHERE scope AND Lead.createdAt BETWEEN from AND to (db.lead.groupBy({ by: ['stage'], _count: { _all: true } }))",
    sources: ['Lead.stage', 'Lead.createdAt', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id).',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'pipeline_conversion_rate',
    label: 'Pipeline conversion rate (won / (won+lost))',
    description:
      'Won deals divided by decided deals (won + lost). Derived value, not an observation. Uses the same status vocabulary as the CRM overview service.',
    category: 'pipeline',
    formula:
      'COUNT(Deal WHERE status IN DEAL_WON_STATUSES) / (COUNT(Deal WHERE status IN DEAL_WON_STATUSES) + COUNT(Deal WHERE status IN DEAL_LOST_STATUSES)) — both scoped and windowed on Deal.createdAt. null when won+lost is 0.',
    sources: ['Deal.status', 'Deal.createdAt', 'Deal.userId', 'Deal.orgId'],
    dedupKey: 'Per deal row (unique Deal.id).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'deals_won',
    label: 'Deals won',
    description: 'Number of deals with a won status created in the window.',
    category: 'pipeline',
    formula: 'COUNT(Deal) WHERE scope AND status IN DEAL_WON_STATUSES AND createdAt BETWEEN from AND to',
    sources: ['Deal.status', 'Deal.createdAt', 'Deal.userId', 'Deal.orgId'],
    dedupKey: 'Per deal row (unique Deal.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'deals_lost',
    label: 'Deals lost',
    description: 'Number of deals with a lost status created in the window.',
    category: 'pipeline',
    formula: 'COUNT(Deal) WHERE scope AND status IN DEAL_LOST_STATUSES AND createdAt BETWEEN from AND to',
    sources: ['Deal.status', 'Deal.createdAt', 'Deal.userId', 'Deal.orgId'],
    dedupKey: 'Per deal row (unique Deal.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'deal_values_won',
    label: 'Deal values won',
    description:
      "Sum of Deal.finalPrice over won deals created in the window. DERIVED aggregate (a sum of recorded prices, not a count). finalPrice is null until the deal closes, so unclosed won deals contribute 0. Amounts are in each deal's recorded currency (Deal.currency, default USD) and are NOT converted across currencies.",
    category: 'pipeline',
    formula:
      'SUM(Deal.finalPrice) WHERE scope AND status IN DEAL_WON_STATUSES AND createdAt BETWEEN from AND to (db.deal.aggregate _sum.finalPrice)',
    sources: ['Deal.finalPrice', 'Deal.status', 'Deal.currency', 'Deal.createdAt', 'Deal.userId', 'Deal.orgId'],
    dedupKey: "Per deal row (unique Deal.id); each deal's finalPrice summed exactly once.",
    observed: false,
    unit: 'currency',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Team activity ─────────────────────────────────────────────────
  {
    id: 'team_activity_totals',
    label: 'Team activity totals (by user)',
    description:
      'Lead activity events created in the window grouped by owning user. Workspace member attribution requires the team:read permission (owner/admin-level roles); without it the metric is unavailable rather than leaked.',
    category: 'team_activity',
    formula:
      "COUNT(LeadActivity) grouped by LeadActivity.userId WHERE scope AND createdAt BETWEEN from AND to (db.leadActivity.groupBy({ by: ['userId'], _count: { _all: true } })). Rows with null userId are reported under the 'unassigned' key.",
    sources: ['LeadActivity.userId', 'LeadActivity.createdAt', 'LeadActivity.orgId'],
    dedupKey: 'Per activity row (unique LeadActivity.id).',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },

  // ── Credits ───────────────────────────────────────────────────────
  {
    id: 'credits_consumed',
    label: 'Credits consumed',
    description:
      'Credits deducted in the window. DERIVED aggregate: the negated sum of the (negative) deduction rows in the credits ledger. Refunds and top-ups (positive rows) are excluded.',
    category: 'credits',
    formula:
      'SUM(-CreditsLedger.credits) WHERE CreditsLedger.userId=userId AND credits < 0 AND createdAt BETWEEN from AND to (db.creditsLedger.aggregate _sum.credits)',
    sources: ['CreditsLedger.credits', 'CreditsLedger.createdAt', 'CreditsLedger.userId'],
    dedupKey:
      'Per ledger row (unique CreditsLedger.id); the (userId, idempotencyKey) unique index already prevents double-charging.',
    observed: false,
    unit: 'credits',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },

  // ── Autopilot ─────────────────────────────────────────────────────
  {
    id: 'autopilot_runs_total',
    label: 'Autopilot runs',
    description: 'Number of autopilot runs created in the window (all statuses: QUEUED, RUNNING, COMPLETED, FAILED, CANCELLED, WAITING, BLOCKED, PAUSED).',
    category: 'autopilot',
    formula: 'COUNT(AutopilotRun) WHERE AutopilotRun.userId=userId AND createdAt BETWEEN from AND to',
    sources: ['AutopilotRun.userId', 'AutopilotRun.createdAt'],
    dedupKey:
      'Per run row (unique AutopilotRun.id); runKey and idempotencyKey are @unique so replayed scheduler ticks converge on one row.',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'autopilot_approvals',
    label: 'Autopilot approvals',
    description:
      'Agent tool-invocation approvals decided in the window (AgentApproval rows with status=approved — the human-approval gate for autopilot actions such as email.send).',
    category: 'autopilot',
    formula:
      "COUNT(AgentApproval) WHERE AgentApproval.userId=userId AND status='approved' AND requestedAt BETWEEN from AND to",
    sources: ['AgentApproval.status', 'AgentApproval.requestedAt', 'AgentApproval.userId'],
    dedupKey: 'Per approval row (unique AgentApproval.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },

  // ── Providers ─────────────────────────────────────────────────────
  {
    id: 'provider_usage_by_type',
    label: 'Provider usage by provider',
    description:
      'AI provider usage events recorded in the window, grouped by provider (what the adapter reported — the telemetry model deliberately records usage, not prices).',
    category: 'providers',
    formula:
      "COUNT(AiUsageEvent) grouped by AiUsageEvent.provider WHERE userId=userId AND createdAt BETWEEN from AND to (db.aiUsageEvent.groupBy({ by: ['provider'], _count: { _all: true } }))",
    sources: ['AiUsageEvent.provider', 'AiUsageEvent.createdAt', 'AiUsageEvent.userId'],
    dedupKey: 'Per usage event row (unique AiUsageEvent.requestId — @unique at the DB level).',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'provider_cost_estimate',
    label: 'Provider cost (estimate)',
    description:
      'Sum of recorded AI cost records (AiCostRecord.costUsd) grouped by model, windowed on createdAt. DERIVED ESTIMATE — it only covers features that record a cost row; usage without a recorded cost contributes 0 and no price is ever invented.',
    category: 'providers',
    formula:
      "SUM(AiCostRecord.costUsd) grouped by AiCostRecord.model WHERE userId=userId AND createdAt BETWEEN from AND to (db.aiCostRecord.groupBy({ by: ['model'], _sum: { costUsd: true } }))",
    sources: ['AiCostRecord.costUsd', 'AiCostRecord.model', 'AiCostRecord.createdAt', 'AiCostRecord.userId'],
    dedupKey: 'Per cost record row (unique AiCostRecord.id).',
    observed: false,
    unit: 'currency',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },
  {
    id: 'provider_source_reconciliation',
    label: 'Provider source reconciliation (usage ↔ cost)',
    description:
      'Cross-source reconciliation of AI usage events against recorded cost rows in the window (#240): matched pairs, usage events without a cost row, cost rows without a matching usage event, and defensively counted duplicate linkage keys. Every count is OBSERVED from loaded rows (bounded at 10,000 rows per source) — never estimated. The full report with sampled ids and notes is served by GET /api/analytics/metrics/reconciliation.',
    category: 'providers',
    formula:
      'Load AiUsageEvent and AiCostRecord rows (userId-scoped, createdAt window, ≤ 10000 rows each — beyond that the metric is honestly null). Linkage key: AiUsageEvent.requestId ↔ AiCostRecord.requestId (nullable on cost rows; null = unlinkable). matched = COUNT(usage rows whose requestId appears on ≥1 cost row); usage_without_cost = usage rows − matched; cost_without_usage = cost rows keyed to no loaded usage event + cost rows with a null requestId (unlinkable); duplicate_usage_request_ids / duplicate_cost_keys = number of sampled duplicate linkage keys (≤10 each).',
    sources: [
      'AiUsageEvent.requestId',
      'AiCostRecord.requestId',
      'AiUsageEvent.createdAt',
      'AiCostRecord.createdAt',
      'AiUsageEvent.userId',
      'AiCostRecord.userId',
    ],
    dedupKey:
      'Per row: usage rows by unique AiUsageEvent.id (requestId is @unique at the DB level — duplicates still counted defensively), cost rows by unique AiCostRecord.id. Unrecorded cost is never estimated (provider usage/spend separation).',
    observed: true,
    unit: 'distribution',
    filters: { dateRange: true, scope: 'user_only', channel: false },
    available: true,
  },

  // ── Data quality ───────────────────────────────────────────────────
  {
    id: 'lead_data_freshness',
    label: 'Lead data freshness',
    description:
      'Share of the lead base that was touched (updated) within the window. Derived value, not an observation. Denominator is the active lead population that existed as of the end of the window.',
    category: 'data_quality',
    formula:
      'COUNT(Lead WHERE scope AND isActive=true AND updatedAt BETWEEN from AND to) / COUNT(Lead WHERE scope AND isActive=true AND createdAt <= to). null when the denominator is 0.',
    sources: ['Lead.updatedAt', 'Lead.createdAt', 'Lead.isActive', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id).',
    observed: false,
    unit: 'rate',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
  {
    id: 'leads_with_complete_contact_data',
    label: 'Leads with complete contact data',
    description:
      'Leads created in the window that have BOTH an email address and a phone number recorded (non-null).',
    category: 'data_quality',
    formula:
      'COUNT(Lead) WHERE scope AND email IS NOT NULL AND phone IS NOT NULL AND createdAt BETWEEN from AND to',
    sources: ['Lead.email', 'Lead.phone', 'Lead.createdAt', 'Lead.userId', 'Lead.orgId'],
    dedupKey: 'Per lead row (unique Lead.id).',
    observed: true,
    unit: 'count',
    filters: { dateRange: true, scope: 'user_and_org', channel: false },
    available: true,
  },
];

/** Metric ids that exist in METRIC_CATALOG and are computable. */
export const AVAILABLE_METRIC_IDS: string[] = METRIC_CATALOG.filter((m) => m.available).map((m) => m.id);

/** All catalog ids (including honest not-available entries). */
export const ALL_METRIC_IDS: string[] = METRIC_CATALOG.map((m) => m.id);

/** Look up a definition by id. */
export function getMetricDefinition(id: string): MetricDefinition | undefined {
  return METRIC_CATALOG.find((m) => m.id === id);
}

export const METRIC_CATEGORIES: MetricCategory[] = [
  'discovery',
  'research',
  'gaps',
  'scoring',
  'outreach',
  'email',
  'replies',
  'meetings',
  'pipeline',
  'team_activity',
  'credits',
  'autopilot',
  'providers',
  'data_quality',
];
