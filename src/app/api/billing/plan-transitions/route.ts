// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/billing/plan-transitions (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// GET ?from=<planId>&to=<planId> — gain/loss preview of a plan change.
// Both plans are validated against the known plan ids. The preview is
// read-only: it describes the existing upgrade/downgrade semantics and
// never implies automatic charging.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { previewPlanTransition } from '@/lib/billing/plan-transitions';
import { PLAN_IDS } from '@/lib/billing/plan-catalog';

export async function GET(request: NextRequest) {
  return withAuth(request, async () => {
    try {
      const { searchParams } = new URL(request.url);
      const from = searchParams.get('from') || '';
      const to = searchParams.get('to') || '';

      if (!from || !to) {
        return NextResponse.json(
          {
            error: 'Query parameters from and to are required (e.g. ?from=free&to=pro).',
            knownPlans: PLAN_IDS,
          },
          { status: 400 }
        );
      }

      const preview = previewPlanTransition({ fromPlan: from, toPlan: to });
      if (!preview.ok) {
        return NextResponse.json(
          { error: preview.error, knownPlans: preview.knownPlans },
          { status: 400 }
        );
      }

      return NextResponse.json(preview);
    } catch (error) {
      console.error('[PlanTransitions] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to preview plan transition' },
        { status: 500 }
      );
    }
  });
}
