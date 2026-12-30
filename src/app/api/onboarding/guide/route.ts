// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/onboarding/guide (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// GET  — guide progress (computed from real artifacts), contextual
//        next-step guidance and honest blocked states.
// POST — {stepId}: the user explicitly marks a step done. This records
//        the `guide_step_completed:<stepId>` adoption event (honest
//        engagement signal) and returns FRESH progress. The step only
//        shows as completed when the real artifact exists — marking
//        alone never completes a step.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getOnboardingGuide,
  recordAdoptionEvent,
} from '@/lib/onboarding/guided-workflow-service';
import { recordGuideStepCompleted } from '@/lib/onboarding/adoption-recorders';
import { GUIDE_STEP_IDS, getGuideStep } from '@/lib/onboarding/guided-workflow-steps';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const guide = await getOnboardingGuide({
        userId: user.id,
        orgId: user.orgId ?? null,
      });
      return NextResponse.json(guide);
    } catch (error) {
      console.error('[OnboardingGuide] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to load onboarding guide' },
        { status: 500 }
      );
    }
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const stepId = typeof body.stepId === 'string' ? body.stepId : '';
      if (!stepId || !GUIDE_STEP_IDS.includes(stepId)) {
        return NextResponse.json(
          {
            error: 'Unknown stepId',
            code: 'UNKNOWN_STEP',
            validStepIds: GUIDE_STEP_IDS,
          },
          { status: 400 }
        );
      }

      // Honest engagement signal — the user marked this step done.
      const eventResult = await recordGuideStepCompleted({
        userId: user.id,
        orgId: user.orgId ?? null,
        stepId,
      });

      // Fresh progress from REAL artifacts — marking alone does not
      // complete a step.
      const guide = await getOnboardingGuide({
        userId: user.id,
        orgId: user.orgId ?? null,
      });
      const step = guide.progress.steps.find((s) => s.id === stepId);

      // If the artifact for this step exists, also record the step's
      // canonical milestone (idempotent) — completion measurement.
      const definition = getGuideStep(stepId);
      if (step?.completed && definition?.milestoneEvent) {
        await recordAdoptionEvent({
          userId: user.id,
          orgId: user.orgId ?? null,
          eventType: definition.milestoneEvent,
        });
      }

      return NextResponse.json({
        success: true,
        stepId,
        // Honest answer: does the artifact-backed progress agree?
        stepCompleted: step?.completed ?? false,
        eventRecorded: eventResult.recorded,
        eventDeduplicated: eventResult.deduplicated,
        progress: guide.progress,
        nextStep: guide.nextStep,
      });
    } catch (error) {
      console.error('[OnboardingGuide] POST failed:', error);
      return NextResponse.json(
        { error: 'Failed to record guide step completion' },
        { status: 500 }
      );
    }
  });
}
