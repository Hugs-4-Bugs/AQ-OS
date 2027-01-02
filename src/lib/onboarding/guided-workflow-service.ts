// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Guided Onboarding Service (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// - getOnboardingGuide: guide progress (real artifacts only) + honest
//   next-step guidance + honest "blocked" states (plan feature missing
//   → what would fix it; no connected email account → connect first).
// - recordAdoptionEvent: IDEMPOTENT adoption telemetry. The
//   AdoptionEvent table has a UNIQUE(userId, eventType, entityRef)
//   constraint — a duplicate insert raises Prisma P2002, which is
//   caught and treated as a no-op (the existing row wins). This
//   function NEVER throws: failures are returned in the result.
//
// Adoption event types are validated against the documented catalog
// below so the table cannot fill up with free-form strings.
// ═══════════════════════════════════════════════════════════════════

import { db as prismaDb } from '@/lib/db';
import {
  GUIDED_WORKFLOW_STEPS,
  GUIDE_STEP_IDS,
  getGuideProgress,
  type GuideDb,
  type GuideProgress,
} from '@/lib/onboarding/guided-workflow-steps';
import {
  checkEntitlement,
  getUpgradeRequiredPlan,
  resolveUserPlan,
  type FeatureKey,
  type PlanType,
} from '@/lib/entitlement-service';

// ── Adoption event type catalog ─────────────────────────────────────
//
// STATIC_ADOPTION_EVENT_TYPES are the fixed milestone/engagement
// events. `guide_step_completed:<stepId>` is a templated family where
// <stepId> is one of the 12 guided workflow step ids (see
// GUIDE_STEP_IDS in guided-workflow-steps.ts). Nothing outside this
// catalog may be written to AdoptionEvent.eventType by this package.
export const STATIC_ADOPTION_EVENT_TYPES = [
  'first_lead_discovered',
  'first_research_reviewed',
  'first_outreach_approved',
  'first_reply_received',
  'first_meeting_scheduled',
  'first_deal_won',
  'guide_completed',
  'feedback_submitted',
  'education_article_viewed',
  'support_escalation_created',
] as const;

export type StaticAdoptionEventType = (typeof STATIC_ADOPTION_EVENT_TYPES)[number];

/** Documented catalog (static types + the templated step family). */
export const ADOPTION_EVENT_TYPES: string[] = [
  ...STATIC_ADOPTION_EVENT_TYPES,
  'guide_step_completed:<stepId>',
];

export const GUIDE_STEP_EVENT_PREFIX = 'guide_step_completed:';

/** True when eventType is in the documented catalog. */
export function isValidAdoptionEventType(eventType: string): boolean {
  if ((STATIC_ADOPTION_EVENT_TYPES as readonly string[]).includes(eventType)) return true;
  if (eventType.startsWith(GUIDE_STEP_EVENT_PREFIX)) {
    const stepId = eventType.slice(GUIDE_STEP_EVENT_PREFIX.length);
    return GUIDE_STEP_IDS.includes(stepId);
  }
  return false;
}

// ── recordAdoptionEvent (idempotent, never throws) ─────────────────

export interface RecordAdoptionEventInput {
  userId: string;
  orgId?: string | null;
  eventType: string;
  /** Dedup scope; "" when not applicable (matches the column default). */
  entityRef?: string;
  metadata?: Record<string, unknown>;
}

export interface RecordAdoptionEventResult {
  /** True when a row for (userId, eventType, entityRef) now exists. */
  recorded: boolean;
  /** True when the insert was skipped because the event already existed. */
  deduplicated: boolean;
  eventId?: string;
  /** Machine-readable reason when nothing was recorded. */
  reason?: 'invalid_event_type' | 'invalid_input' | 'error';
  /** Human-readable detail (e.g. error message). */
  detail?: string;
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: string; message?: string };
  return e.code === 'P2002' || !!e.message?.includes('Unique constraint failed');
}

/**
 * Record an adoption event. IDEMPOTENT by design: the
 * @@unique([userId, eventType, entityRef]) constraint means a second
 * insert with the same identity raises P2002 — caught here and turned
 * into a no-op success (the pre-existing row is authoritative).
 */
export async function recordAdoptionEvent(
  input: RecordAdoptionEventInput
): Promise<RecordAdoptionEventResult> {
  const { userId, eventType } = input;
  const orgId = input.orgId ?? null;
  const entityRef = input.entityRef ?? '';

  if (!userId || typeof userId !== 'string') {
    return { recorded: false, deduplicated: false, reason: 'invalid_input', detail: 'userId is required' };
  }
  if (!isValidAdoptionEventType(eventType)) {
    return {
      recorded: false,
      deduplicated: false,
      reason: 'invalid_event_type',
      detail: `eventType '${eventType}' is not in the ADOPTION_EVENT_TYPES catalog`,
    };
  }

  let metadataJson = '{}';
  if (input.metadata !== undefined) {
    try {
      metadataJson = JSON.stringify(input.metadata);
    } catch {
      metadataJson = '{}';
    }
  }

  try {
    const event = await prismaDb.adoptionEvent.create({
      data: { userId, orgId, eventType, entityRef, metadata: metadataJson },
      select: { id: true },
    });
    return { recorded: true, deduplicated: false, eventId: event.id };
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Duplicate — the event was already recorded; this is a no-op.
      return { recorded: true, deduplicated: true };
    }
    return {
      recorded: false,
      deduplicated: false,
      reason: 'error',
      detail: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

// ── Guide requirements (plan gating + contextual dependencies) ──────

/** Plan feature each step depends on (undefined = available on every plan). */
const STEP_REQUIRED_FEATURE: Record<string, FeatureKey> = {
  discover_leads: 'lead_discovery',
  review_research: 'deep_analysis',
  find_gaps: 'deep_analysis',
  view_opportunity_report: 'deep_analysis',
  score_and_explain: 'deep_analysis',
  personalize_outreach: 'outreach_messages',
  review_outreach_draft: 'outreach_messages',
  send_approved_outreach: 'outreach_messages',
  handle_reply: 'outreach_messages',
};

/** Short authored "how to do this" hints, shown as contextual help. */
const STEP_ACTION_HINTS: Record<string, string> = {
  connect_account: 'Go to Connected Accounts and connect an email or chat account.',
  discover_leads: 'Run discovery from the Leads page with a niche and a location.',
  review_research: 'Open a lead and read the research report before writing anything.',
  find_gaps: 'In the research view, read the weaknesses list — that is your pitch hook.',
  view_opportunity_report: 'Open the opportunity report to see estimated deal value and suggested services.',
  score_and_explain: 'Check the lead scores and their explanations to decide who to contact first.',
  personalize_outreach: 'Generate a first-touch draft from the lead view, then edit it.',
  review_outreach_draft: 'Read the draft, edit it, then approve it. Nothing sends without approval.',
  send_approved_outreach: 'Send the approved draft through your connected account.',
  handle_reply: 'When a lead replies, answer from the conversation view.',
  schedule_meeting: 'Create a meeting for the lead; connect a calendar to auto-place the invite.',
  track_pipeline: 'Create the deal and follow it through your pipeline stages.',
};

export interface GuideStepGuidance {
  stepId: string;
  title: string;
  actionHint: string;
  state: 'available' | 'blocked';
  /** Present when state === 'blocked'. */
  blockedReason?: string;
  /** Minimum plan that unlocks a plan-gated step (from the entitlement config). */
  requiredPlan?: PlanType;
  /** Concrete next actions. */
  whatToDo: string[];
}

export interface OnboardingGuide {
  progress: GuideProgress;
  plan: PlanType;
  planSource: 'db' | 'fallback';
  /** First incomplete step with contextual guidance, or null when done. */
  nextStep: GuideStepGuidance | null;
  /** All incomplete steps that are currently blocked, with reasons. */
  blockedSteps: GuideStepGuidance[];
  /** How to reach a human (existing channels — not invented). */
  support: {
    supportTicketsUrl: string;
    knowledgeBaseUrl: string;
    feedbackUrl: string;
  };
}

function planFixSteps(feature: FeatureKey, requiredPlan: PlanType | null): string[] {
  if (!requiredPlan) {
    return [
      `The '${feature}' feature is not enabled on any plan — contact support to confirm availability.`,
    ];
  }
  return [
    `Upgrade to the ${requiredPlan} plan to unlock '${feature}'.`,
    'Upgrades go through explicit checkout — nothing is charged automatically.',
  ];
}

/**
 * Full onboarding guide: progress from real artifacts, contextual
 * next-step guidance, and honest blocked states. Also (idempotently)
 * records the `guide_completed` milestone the first time every step
 * has real evidence — completion is measured, not self-reported.
 */
export async function getOnboardingGuide(params: {
  userId: string;
  orgId?: string | null;
  db?: GuideDb;
}): Promise<OnboardingGuide> {
  const { userId } = params;
  const orgId = params.orgId ?? null;
  const db = params.db ?? (prismaDb as unknown as GuideDb);

  const [progress, planResult] = await Promise.all([
    getGuideProgress({ db, userId, orgId }),
    resolveUserPlan(userId),
  ]);
  const plan = planResult.plan;

  // Connected email account check (dependency of the send step).
  let hasConnectedEmailAccount = false;
  try {
    hasConnectedEmailAccount =
      (await db.connectedAccount.count({
        where: { userId, status: 'connected', accountType: 'email' },
      })) > 0;
  } catch {
    hasConnectedEmailAccount = false;
  }

  const guidanceFor = (stepId: string, title: string): GuideStepGuidance => {
    const actionHint = STEP_ACTION_HINTS[stepId] ?? 'Complete this step from the dashboard.';
    const feature = STEP_REQUIRED_FEATURE[stepId];
    const whatToDo = [actionHint];

    if (feature && !checkEntitlement(plan, feature)) {
      const requiredPlan = getUpgradeRequiredPlan(plan, feature);
      return {
        stepId,
        title,
        actionHint,
        state: 'blocked',
        blockedReason: `The '${feature}' feature is not available on the ${plan} plan.`,
        requiredPlan: requiredPlan ?? undefined,
        whatToDo: [...planFixSteps(feature, requiredPlan), ...whatToDo],
      };
    }
    if (stepId === 'send_approved_outreach' && !hasConnectedEmailAccount) {
      return {
        stepId,
        title,
        actionHint,
        state: 'blocked',
        blockedReason:
          'Sending requires a connected email account. Outreach can be drafted, but nothing can be sent until an account is connected.',
        whatToDo: ['Connect an email account under Connected Accounts.', actionHint],
      };
    }
    return { stepId, title, actionHint, state: 'available', whatToDo };
  };

  const nextIncomplete = progress.steps.find((s) => !s.completed);
  const nextStep = nextIncomplete ? guidanceFor(nextIncomplete.id, nextIncomplete.title) : null;

  const blockedSteps: GuideStepGuidance[] = progress.steps
    .filter((s) => !s.completed)
    .map((s) => guidanceFor(s.id, s.title))
    .filter((g) => g.state === 'blocked');

  // Measure completion: when every step has real evidence, record the
  // guide_completed milestone (idempotent — safe to call every time).
  if (progress.totalSteps > 0 && progress.completedCount === progress.totalSteps) {
    await recordAdoptionEvent({ userId, orgId, eventType: 'guide_completed' });
  }

  return {
    progress,
    plan,
    planSource: planResult.source,
    nextStep,
    blockedSteps,
    support: {
      supportTicketsUrl: '/api/support/tickets',
      knowledgeBaseUrl: '/api/support/kb',
      feedbackUrl: '/api/onboarding/feedback',
    },
  };
}
