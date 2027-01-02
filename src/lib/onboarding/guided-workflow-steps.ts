// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Guided Onboarding Workflow (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// The 12-stage first-successful-workflow definition. Every stage's
// completion check is resolved from REAL DATABASE ARTIFACTS ONLY —
// a step is never marked complete without evidence of the matching
// row(s) existing (Lead, LeadAnalysis, LeadScore, OutreachMessage,
// MessageDraft, ConnectedAccount, Meeting, Deal). No self-reported
// "done" flag exists: when the user marks a step done in the UI the
// guide route records an adoption event, but the step only SHOWS as
// completed when the underlying artifact exists.
//
// Tenancy: checks are scoped to the user, or to the whole organization
// when an orgId is supplied (any org member's artifact counts, because
// the first successful workflow is a team outcome).
// ═══════════════════════════════════════════════════════════════════

// ── Minimal structural DB surface used by step checks ───────────────
// Intentionally loose: the real PrismaClient satisfies this structurally
// and unit tests can pass a plain mock. Only the models the 12 checks
// actually touch are declared.
export interface GuideDb {
  connectedAccount: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  lead: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  leadAnalysis: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  leadScore: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  outreachMessage: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  messageDraft: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  meeting: { count(args: { where?: Record<string, unknown> }): Promise<number> };
  deal: { count(args: { where?: Record<string, unknown> }): Promise<number> };
}

export interface GuideScope {
  userId: string;
  orgId: string | null;
}

export type CompletionCheck = (db: GuideDb, scope: GuideScope) => Promise<boolean>;

export interface GuideStep {
  /** Stable machine id — also used as the adoption-event entityRef. */
  id: string;
  /** 1-based position in the ordered workflow. */
  order: number;
  title: string;
  description: string;
  /** What real artifact proves this step happened (shown in the UI). */
  evidenceHint: string;
  /** Optional canonical adoption milestone this step corresponds to. */
  milestoneEvent?: string;
  /** REAL artifact-existence check. Must never return true without evidence. */
  completionCheck: CompletionCheck;
}

// ── Outreach status evidence (mirrors OutreachMessage.status lifecycle:
// draft, approval_required, queued, sending, provider_accepted, sent,
// delivered, opened, replied, bounced, failed, rejected, rate_limited,
// retrying, cancelled — the schema comment states "sent" is only ever
// set when the provider confirms acceptance). ─────────────────────────
export const OUTREACH_DRAFT_STATUSES = ['draft', 'approval_required'] as const;
export const OUTREACH_APPROVED_STATUSES = [
  'queued',
  'sending',
  'provider_accepted',
  'sent',
  'delivered',
  'opened',
  'replied',
] as const;
export const OUTREACH_SENT_STATUSES = ['sent', 'delivered', 'opened', 'replied'] as const;
export const OUTREACH_REPLIED_STATUSES = ['replied'] as const;

// ── Tenancy scope helpers ───────────────────────────────────────────

/** Where-clause for models with direct userId + orgId columns. */
function ownershipScope(scope: GuideScope): Record<string, unknown> {
  return scope.orgId
    ? { OR: [{ userId: scope.userId }, { orgId: scope.orgId }] }
    : { userId: scope.userId };
}

/** Where-clause for lead-scoped child models (LeadAnalysis, LeadScore). */
function leadChildScope(scope: GuideScope): Record<string, unknown> {
  return { lead: ownershipScope(scope) };
}

/**
 * Count rows, treating any query error as "no evidence" (a step whose
 * proof cannot be verified is NOT complete — honest default).
 */
async function evidenceCount(
  db: GuideDb,
  model: keyof GuideDb,
  where: Record<string, unknown>
): Promise<number> {
  try {
    const result = await (db[model] as unknown as {
      count(args: { where?: Record<string, unknown> }): Promise<number>;
    }).count({ where });
    return typeof result === 'number' ? result : 0;
  } catch {
    return 0;
  }
}

// ── The 12 stages ───────────────────────────────────────────────────
//
// Ordered after the real acquisition pipeline:
// connect → discover → research → gaps → opportunity → score →
// personalize → review draft → send → reply → meeting → pipeline.
export const GUIDED_WORKFLOW_STEPS: GuideStep[] = [
  {
    id: 'connect_account',
    order: 1,
    title: 'Connect an account',
    description:
      'Connect at least one sending or calendar account (email, chat) so the platform can act on your behalf later in the workflow. Without a connected account, outreach can only be drafted, never sent.',
    evidenceHint: 'A ConnectedAccount row with status "connected" exists for you.',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'connectedAccount', {
        userId: scope.userId,
        status: 'connected',
      })) > 0,
  },
  {
    id: 'discover_leads',
    order: 2,
    title: 'Discover your first leads',
    description:
      'Run lead discovery for a niche and location. Discovery searches public business data and saves the matching businesses as leads.',
    evidenceHint: 'At least one Lead row exists in your workspace.',
    milestoneEvent: 'first_lead_discovered',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'lead', ownershipScope(scope))) > 0,
  },
  {
    id: 'review_research',
    order: 3,
    title: 'Review the research',
    description:
      'Open a lead and review the research report: website quality, digital maturity and the signals behind them. Research is grounded in public data and every score cites its evidence.',
    evidenceHint: 'At least one LeadAnalysis row exists for a lead in your workspace.',
    milestoneEvent: 'first_research_reviewed',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'leadAnalysis', leadChildScope(scope))) > 0,
  },
  {
    id: 'find_gaps',
    order: 4,
    title: 'Find the gaps',
    description:
      'Read the weaknesses the research identified (missing website features, poor reviews, low digital maturity). These gaps are the reason a lead needs your service and the hook for your outreach.',
    evidenceHint: 'A LeadAnalysis with a non-empty weaknesses list exists.',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'leadAnalysis', {
        ...leadChildScope(scope),
        weaknesses: { not: null },
        NOT: [{ weaknesses: '[]' }, { weaknesses: '' }],
      })) > 0,
  },
  {
    id: 'view_opportunity_report',
    order: 5,
    title: 'View the opportunity report',
    description:
      'Open the opportunity report for the analyzed lead: estimated deal value and recommended services, so you know what to pitch and at what size before you write a single word.',
    evidenceHint:
      'A LeadAnalysis with an estimated deal value or recommended services exists.',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'leadAnalysis', {
        ...leadChildScope(scope),
        OR: [
          { estimatedDealValueInr: { not: null } },
          { estimatedDealValueUsd: { not: null } },
          { recommendedServices: { not: null } },
        ],
      })) > 0,
  },
  {
    id: 'score_and_explain',
    order: 6,
    title: 'Score and prioritize',
    description:
      'Look at the lead scores (reply likelihood, conversion, urgency, revenue potential) and their explanations. Scores rank who to contact first — each score ships with the reasoning behind it.',
    evidenceHint: 'At least one LeadScore row exists for a lead in your workspace.',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'leadScore', leadChildScope(scope))) > 0,
  },
  {
    id: 'personalize_outreach',
    order: 7,
    title: 'Personalize outreach',
    description:
      'Generate a personalized first-touch message. The AI drafts from the research; you always keep the final word — nothing is ever sent without your review.',
    evidenceHint: 'An OutreachMessage in draft or MessageDraft row exists.',
    completionCheck: async (db, scope) => {
      const drafts = await evidenceCount(db, 'outreachMessage', {
        userId: scope.userId,
        status: { in: [...OUTREACH_DRAFT_STATUSES] },
      });
      if (drafts > 0) return true;
      return (await evidenceCount(db, 'messageDraft', { userId: scope.userId })) > 0;
    },
  },
  {
    id: 'review_outreach_draft',
    order: 8,
    title: 'Review the draft outreach',
    description:
      'Read the draft end to end, edit what you would actually say, then approve it. A draft that has moved past the approval gate (queued or later) proves a human reviewed it.',
    evidenceHint:
      'An OutreachMessage in a post-approval state (queued/sending/provider_accepted/sent or later), or an approved MessageDraft.',
    milestoneEvent: 'first_outreach_approved',
    completionCheck: async (db, scope) => {
      const advanced = await evidenceCount(db, 'outreachMessage', {
        userId: scope.userId,
        status: { in: [...OUTREACH_APPROVED_STATUSES] },
      });
      if (advanced > 0) return true;
      return (
        (await evidenceCount(db, 'messageDraft', {
          userId: scope.userId,
          status: 'approved',
        })) > 0
      );
    },
  },
  {
    id: 'send_approved_outreach',
    order: 9,
    title: 'Send the approved outreach',
    description:
      'Send the message you approved. Sending happens only through your connected account, and a message is marked sent only after the provider confirms acceptance.',
    evidenceHint: 'An OutreachMessage in status sent/delivered/opened/replied exists.',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'outreachMessage', {
        userId: scope.userId,
        status: { in: [...OUTREACH_SENT_STATUSES] },
      })) > 0,
  },
  {
    id: 'handle_reply',
    order: 10,
    title: 'Handle the reply',
    description:
      'When a lead answers, read the reply, check the suggested response framing and reply from the conversation view. Replies are the moment research pays off.',
    evidenceHint: 'An OutreachMessage with repliedAt set (or status "replied") exists.',
    milestoneEvent: 'first_reply_received',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'outreachMessage', {
        userId: scope.userId,
        OR: [
          { repliedAt: { not: null } },
          { status: { in: [...OUTREACH_REPLIED_STATUSES] } },
        ],
      })) > 0,
  },
  {
    id: 'schedule_meeting',
    order: 11,
    title: 'Schedule a meeting',
    description:
      'Turn the conversation into a call. Create a meeting for the lead — with a calendar connected the invite is placed on your calendar automatically.',
    evidenceHint: 'At least one Meeting row exists in your workspace.',
    milestoneEvent: 'first_meeting_scheduled',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'meeting', ownershipScope(scope))) > 0,
  },
  {
    id: 'track_pipeline',
    order: 12,
    title: 'Track the pipeline',
    description:
      'Create the deal for the lead and watch it move through your pipeline stages. A deal in the pipeline is the artifact that the first full workflow is complete.',
    evidenceHint: 'At least one Deal row exists in your workspace.',
    milestoneEvent: 'first_deal_won',
    completionCheck: async (db, scope) =>
      (await evidenceCount(db, 'deal', ownershipScope(scope))) > 0,
  },
];

/** All valid step ids, in workflow order. */
export const GUIDE_STEP_IDS: string[] = GUIDED_WORKFLOW_STEPS.map((s) => s.id);

/** Look up a step definition by id. */
export function getGuideStep(stepId: string): GuideStep | undefined {
  return GUIDED_WORKFLOW_STEPS.find((s) => s.id === stepId);
}

export interface GuideStepProgress {
  id: string;
  title: string;
  description: string;
  completed: boolean;
  evidenceHint: string;
}

export interface GuideProgress {
  steps: GuideStepProgress[];
  completedCount: number;
  totalSteps: number;
  /** Fraction of steps completed, 0–1 (two decimals). */
  completionRate: number;
}

/**
 * Count completed steps from real artifacts (all checks run in
 * parallel; every check failure counts as incomplete).
 */
export async function countCompletedSteps(
  db: GuideDb,
  scope: GuideScope
): Promise<number> {
  const results = await Promise.all(
    GUIDED_WORKFLOW_STEPS.map((step) => step.completionCheck(db, scope))
  );
  return results.filter(Boolean).length;
}

/**
 * Full guide progress, computed from artifacts only. Accepts an
 * injected db (the Prisma client satisfies GuideDb structurally) so
 * callers and tests can pass their own handle.
 */
export async function getGuideProgress(params: {
  db: GuideDb;
  userId: string;
  orgId?: string | null;
}): Promise<GuideProgress> {
  const { db, userId } = params;
  const orgId = params.orgId ?? null;
  const scope: GuideScope = { userId, orgId };

  const checks = await Promise.all(
    GUIDED_WORKFLOW_STEPS.map((step) => step.completionCheck(db, scope))
  );

  const steps: GuideStepProgress[] = GUIDED_WORKFLOW_STEPS.map((step, i) => ({
    id: step.id,
    title: step.title,
    description: step.description,
    completed: checks[i] === true,
    evidenceHint: step.evidenceHint,
  }));

  const completedCount = steps.filter((s) => s.completed).length;
  const totalSteps = steps.length;

  return {
    steps,
    completedCount,
    totalSteps,
    completionRate:
      totalSteps === 0 ? 0 : Math.round((completedCount / totalSteps) * 100) / 100,
  };
}
