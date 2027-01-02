// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/onboarding/adoption (NEW-09, #250)
// ═══════════════════════════════════════════════════════════════════
//
// Workspace-scoped adoption measurement summary, computed from
// AdoptionEvent rows only (observed values — never estimates):
//
//   • onboarding completion — distinct guided-workflow steps for which
//     any workspace member has a `guide_step_completed:<stepId>` event,
//     divided by the 12 total steps. This is the MARKED-STEPS rate;
//     artifact-backed completion stays in /api/onboarding/guide.
//   • active users — distinct users with at least one adoption event in
//     the last 30 days.
//   • event counts by type — observed counts over the last 30 days.
//
// Zero-denominator cases return honest zeros with an explanatory note
// (no fake numbers, no guessed averages).
//
// Tenancy: events are scoped to the actor's workspace — org users see
// their organization's events; personal users see their own. Member-
// visible: any authenticated workspace member may read the summary.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { GUIDE_STEP_IDS } from '@/lib/onboarding/guided-workflow-steps';
// Canonical step-event prefix (single source of truth — the catalog
// lives in guided-workflow-service).
import { GUIDE_STEP_EVENT_PREFIX } from '@/lib/onboarding/guided-workflow-service';

const WINDOW_DAYS = 30;

interface AdoptionEventRow {
  userId: string;
  eventType: string;
  occurredAt: Date;
}

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      // Workspace scope: an org member's events carry the orgId; a
      // personal workspace's events carry only the userId.
      const scope: Record<string, string> = user.orgId
        ? { orgId: user.orgId }
        : { userId: user.id };

      const windowStart = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

      // Two bounded reads: AdoptionEvent rows are idempotent per
      // (userId, eventType, entityRef), so the all-time read is bounded
      // by members × catalog size, not by activity volume.
      const [allTimeRows, windowRows] = await Promise.all([
        db.adoptionEvent.findMany({
          where: scope,
          select: { userId: true, eventType: true, occurredAt: true },
        }),
        db.adoptionEvent.findMany({
          where: { ...scope, occurredAt: { gte: windowStart } },
          select: { userId: true, eventType: true, occurredAt: true },
        }),
      ]);

      // Onboarding completion from marked steps (all-time, observed).
      const markedStepIds = new Set(
        (allTimeRows as AdoptionEventRow[])
          .map((row) => row.eventType)
          .filter((type) => type.startsWith(GUIDE_STEP_EVENT_PREFIX))
          .map((type) => type.slice(GUIDE_STEP_EVENT_PREFIX.length))
          // Defensive: only real step ids count (writes are validated,
          // but a corrupted row must not inflate the rate).
          .filter((stepId) => GUIDE_STEP_IDS.includes(stepId))
      );
      const stepsDone = markedStepIds.size;
      const totalSteps = GUIDE_STEP_IDS.length;
      const completionRate =
        totalSteps === 0 ? 0 : Math.round((stepsDone / totalSteps) * 100) / 100;

      // Active users + event counts by type (last 30 days, observed).
      const windowTyped = windowRows as AdoptionEventRow[];
      const activeUserIds = new Set(windowTyped.map((row) => row.userId));
      const eventsByType: Record<string, number> = {};
      for (const row of windowTyped) {
        eventsByType[row.eventType] = (eventsByType[row.eventType] ?? 0) + 1;
      }

      const noEvents = allTimeRows.length === 0;

      return NextResponse.json({
        scope: {
          orgId: user.orgId ?? null,
          userId: user.orgId ? null : user.id,
        },
        windowDays: WINDOW_DAYS,
        onboarding: {
          stepsDone,
          totalSteps,
          completionRate,
          note: noEvents
            ? 'No adoption events recorded yet — these are observed zeros, not estimates.'
            : `Marked-step completion: ${stepsDone} of ${totalSteps} guided steps marked done by workspace members. Artifact-backed completion is shown in the onboarding guide.`,
        },
        activeUsers: {
          count: activeUserIds.size,
          windowDays: WINDOW_DAYS,
          note:
            activeUserIds.size === 0
              ? 'No workspace member recorded an adoption event in the last 30 days (observed zero).'
              : `Distinct workspace members with at least one adoption event in the last ${WINDOW_DAYS} days.`,
        },
        eventsByType,
        totalEventsLast30d: windowTyped.length,
        ...(noEvents
          ? {
              note: 'No adoption events recorded in this workspace yet — all values above are observed zeros, not estimates.',
            }
          : {}),
      });
    } catch (error) {
      console.error('[OnboardingAdoption] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to load adoption summary' },
        { status: 500 }
      );
    }
  });
}
