// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/credits/explain (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Explain why an action would currently be allowed or rejected for the
// authenticated user: which plan/feature gate or credit check applies,
// what it would cost, the current balance, and what would fix a
// rejection. This endpoint EXPLAINS the existing checks — it never
// bypasses them.
//
//   GET  ?action=<creditAction>  — personal eligibility check
//   GET  (no action)             — full action-cost table (canonical
//                                  prices + descriptions + sources)
//   POST { action: '<creditAction>' }
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { explainRejection, getActionCosts } from '@/lib/billing/credit-transparency';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const action = searchParams.get('action') || '';

      if (!action) {
        // No action selected — return the full action-cost table so
        // clients can render prices from one canonical source.
        const costs = getActionCosts();
        return NextResponse.json({
          actions: costs.actions,
          sources: costs.sources,
          usage: 'Add ?action=<action> for a personal eligibility check.',
        });
      }

      const explanation = await explainRejection({ action, userId: user.id });
      return NextResponse.json(explanation);
    } catch (error) {
      console.error('[CreditsExplain] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to explain action eligibility' },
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

      const action = typeof body.action === 'string' ? body.action : '';
      if (!action) {
        return NextResponse.json(
          {
            error: 'Field action is required.',
            knownActions: getActionCosts().actions.map((a) => a.action),
          },
          { status: 400 }
        );
      }

      const explanation = await explainRejection({ action, userId: user.id });
      return NextResponse.json(explanation);
    } catch (error) {
      console.error('[CreditsExplain] POST failed:', error);
      return NextResponse.json(
        { error: 'Failed to explain action eligibility' },
        { status: 500 }
      );
    }
  });
}
