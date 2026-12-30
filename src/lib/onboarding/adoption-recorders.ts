// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Adoption Recorders (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// Pure wiring helpers around recordAdoptionEvent. Every helper is
// NEVER-THROW: telemetry must never break the product flow it
// measures, so all failures are swallowed into the returned result.
//
// IMPORTANT — integration note for the orchestrator:
// This package deliberately does NOT modify existing routes/services.
// These recorders are exported so first-milestone moments can be
// wired later at their natural call sites. Recommended wiring points
// (all after the artifact is durably created, so the event is honest):
//
//   first_lead_discovered    → after a Lead row is created by the
//                              discovery pipeline (POST /api/leads,
//                              /api/discovery/* handlers)
//   first_research_reviewed  → after a LeadAnalysis row is created
//                              (business-research-service /
//                              analyze handlers)
//   first_outreach_approved  → where an OutreachMessage moves past
//                              the approval gate (status leaves
//                              draft/approval_required) or a
//                              MessageDraft is approved
//   first_reply_received     → reply-handler when an OutreachMessage
//                              is first marked replied/repliedAt set
//   first_meeting_scheduled  → after a Meeting row is created
//   first_deal_won           → after the first Deal row is created
//   feedback_submitted       → POST /api/onboarding/feedback (already
//                              wired in this package) and, if
//                              desired, the general /api/feedback
//                              route
//   education_article_viewed → when an education article body is
//                              fetched with ?id= (GET route already
//                              records this)
//   support_escalation_created → where a SupportTicket is created
//                              (src/lib/support-service.ts
//                              createSupportTicket)
//
// All of these are IDEMPOTENT (unique constraint on
// (userId, eventType, entityRef)), so wiring them in repeated code
// paths (per-lead, per-run) is safe: only the first occurrence is
// kept.
// ═══════════════════════════════════════════════════════════════════

import {
  recordAdoptionEvent,
  type RecordAdoptionEventResult,
} from '@/lib/onboarding/guided-workflow-service';
import { GUIDE_STEP_IDS } from '@/lib/onboarding/guided-workflow-steps';

/** Canonical first-workflow milestones (same set as the catalog). */
export const ONBOARDING_MILESTONES = [
  'first_lead_discovered',
  'first_research_reviewed',
  'first_outreach_approved',
  'first_reply_received',
  'first_meeting_scheduled',
  'first_deal_won',
  'guide_completed',
] as const;

export type OnboardingMilestone = (typeof ONBOARDING_MILESTONES)[number];

export interface RecordMilestoneInput {
  userId: string;
  orgId?: string | null;
  milestone: OnboardingMilestone;
  /** Optional durable reference (e.g. leadId) — part of the dedup identity. */
  entityRef?: string;
  metadata?: Record<string, unknown>;
}

/** The result is always a no-throw result object, never an exception. */
export type RecorderResult = RecordAdoptionEventResult;

/**
 * Record a canonical onboarding milestone (never throws, idempotent).
 * `milestone` may also be a guided step id, which is recorded as
 * `guide_step_completed:<stepId>`.
 */
export async function recordOnboardingMilestone(
  input: RecordMilestoneInput
): Promise<RecorderResult> {
  const isStepId = GUIDE_STEP_IDS.includes(input.milestone);
  const eventType = isStepId
    ? `guide_step_completed:${input.milestone}`
    : input.milestone;

  try {
    return await recordAdoptionEvent({
      userId: input.userId,
      orgId: input.orgId,
      eventType,
      entityRef: input.entityRef,
      metadata: input.metadata,
    });
  } catch {
    // Belt-and-braces: recordAdoptionEvent is already never-throw, but
    // telemetry helpers must guarantee it at their own boundary too.
    return { recorded: false, deduplicated: false, reason: 'error', detail: 'recorder failed safely' };
  }
}

/**
 * Record `guide_step_completed:<stepId>` — used by the onboarding
 * guide route when the user explicitly marks a step done. Marking is
 * an honest engagement signal; step COMPLETION still requires the
 * real artifact (see guided-workflow-steps.ts).
 */
export async function recordGuideStepCompleted(params: {
  userId: string;
  orgId?: string | null;
  stepId: string;
}): Promise<RecorderResult> {
  return recordOnboardingMilestone({
    userId: params.userId,
    orgId: params.orgId,
    milestone: params.stepId as OnboardingMilestone,
  });
}

/** Record `education_article_viewed` with the article id as entityRef. */
export async function recordEducationArticleViewed(params: {
  userId: string;
  articleId: string;
}): Promise<RecorderResult> {
  try {
    return await recordAdoptionEvent({
      userId: params.userId,
      eventType: 'education_article_viewed',
      entityRef: params.articleId,
    });
  } catch {
    return { recorded: false, deduplicated: false, reason: 'error', detail: 'recorder failed safely' };
  }
}

/** Record `feedback_submitted`. */
export async function recordFeedbackSubmitted(params: {
  userId: string;
  entityRef?: string;
  metadata?: Record<string, unknown>;
}): Promise<RecorderResult> {
  try {
    return await recordAdoptionEvent({
      userId: params.userId,
      eventType: 'feedback_submitted',
      entityRef: params.entityRef ?? '',
      metadata: params.metadata,
    });
  } catch {
    return { recorded: false, deduplicated: false, reason: 'error', detail: 'recorder failed safely' };
  }
}

/** Record `support_escalation_created` with the ticket number as entityRef. */
export async function recordSupportEscalationCreated(params: {
  userId: string;
  ticketNumber: string;
}): Promise<RecorderResult> {
  try {
    return await recordAdoptionEvent({
      userId: params.userId,
      eventType: 'support_escalation_created',
      entityRef: params.ticketNumber,
    });
  } catch {
    return { recorded: false, deduplicated: false, reason: 'error', detail: 'recorder failed safely' };
  }
}

/**
 * Machine-readable integration note (kept as data so tests can pin it
 * and future wiring agents can read it without parsing comments).
 */
export const ADOPTION_RECORDER_INTEGRATION_NOTES = `Adoption recorders are exported but intentionally unwired in existing
product code (NEW-09 constraint: no modification of existing files).
See the header comment of src/lib/onboarding/adoption-recorders.ts for
the recommended call-site mapping. All recorders are idempotent and
never-throw, so they can be added after durable artifact creation
without duplicating events or risking regressions.`;
