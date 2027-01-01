// ═══════════════════════════════════════════════════════════════════
// GET /api/ai/budget — AI budget status surface (Mandate 5.3/5.5)
//
// Reports, for the authenticated user:
//   - managed: the managed-AI inference budget (explicit workspace
//     opt-in, default off; counted managed calls this month; the hard
//     monthly ceiling; remaining). DISTINCT from product-action
//     credits — never interchangeable.
//   - providers: workspace per-AI-provider budget rows (kill-switch +
//     monthly request ceilings) with current-month usage.
//   - spendBasis: honest statement that per-request USD cost is not
//     measurable today; the budget unit is a counted provider call.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getAIBudgetOverview } from '@/lib/ai/budget-enforcement';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const overview = await getAIBudgetOverview(user.id);
      return NextResponse.json({
        success: true,
        ...overview,
        // Product-action credits meter product features; they are NOT a
        // dollar spend limit and never gate provider spend.
        note: 'Managed inference budget is counted in provider calls and is separate from product-action credits. Per-request USD cost is not reported by providers; dollar spend is shown as unavailable, never estimated.',
      });
    } catch (error) {
      console.error('[API /ai/budget] Error:', error);
      return NextResponse.json(
        { error: 'Failed to get AI budget status' },
        { status: 500 }
      );
    }
  });
}
