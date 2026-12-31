// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Adoption Recorders (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// Pure wiring helpers around recordAdoptionEvent. Every helper is
// NEVER-THROW: telemetry must never break the product flow it
// measures, so all failures are swallowed into the returned result.
//
// IMPORTANT — integration note (updated for NEW-09 wiring, #250):
// The engagement recorders below are WIRED at their natural call
// sites (all idempotent, so repeated calls are safe):
//
//   guide_step_completed:<stepId> → POST /api/onboarding/guide calls
//                              recordGuideStepCompleted when the user
//                              explicitly marks a step done (engagement
//                              signal; completion still needs the
//                              artifact)
//   education_article_viewed  → GET /api/onboarding/education?id=<slug>
//                              calls recordEducationArticleViewed on the
//                              detail (body) read
//   feedback_submitted       → POST /api/onboarding/feedback calls
//                              recordFeedbackSubmitted after the
//                              FeedbackReport create attempt
//   support_escalation_created → POST /api/support/diagnostics calls
//                              recordSupportEscalationCreated when a
//                              diagnostics bundle is attached to a
//                              support ticket
//
// First-milestone moments (first_lead_discovered, first_research_
// reviewed, first_outreach_approved, first_reply_received,
// first_meeting_scheduled, first_deal_won) are partially measured by
// the guide route (it records a step's canonical milestoneEvent when
// the marked step ALSO has artifact evidence) and by
// getOnboardingGuide (guide_completed). Wiring them directly at the
// artifact-creation sites (discovery, research, reply, meeting and
// deal pipelines) remains future work — those files are outside the
// NEW-09 change scope.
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
 * Updated for the NEW-09 wiring pass (#250) to state WHERE each
 * recorder is actually called today.
 */
export const ADOPTION_RECORDER_INTEGRATION_NOTES = `Adoption recorder wiring status (NEW-09, #250):
- recordGuideStepCompleted: WIRED in POST /api/onboarding/guide (user marks a step done; engagement signal only — completion still requires the real artifact).
- recordEducationArticleViewed: WIRED in GET /api/onboarding/education?id=<slug> (detail/body read fires idempotent view telemetry).
- recordFeedbackSubmitted: WIRED in POST /api/onboarding/feedback (after the FeedbackReport create attempt; entityRef = ticket number when the record exists).
- recordSupportEscalationCreated: WIRED in POST /api/support/diagnostics (best-effort, when a redacted diagnostics bundle is attached to a support ticket).
- recordOnboardingMilestone: used internally by recordGuideStepCompleted; canonical milestone events are also recorded by the guide route when a marked step has artifact evidence, and guide_completed is recorded by getOnboardingGuide. Direct wiring at artifact-creation sites (discovery/research/reply/meeting/deal pipelines) is still recommended future work — those files were outside the NEW-09 wiring scope.
All recorders are idempotent ((userId, eventType, entityRef) unique constraint) and never-throw, so existing wiring cannot double-record or regress the flows they measure.`;
