// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/credits/provider-spend (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Honest separation of product-action credits (CreditsLedger) from AI
// provider usage (AiUsageEvent telemetry) and recorded provider cost
// (AiCostRecord). When provider-side cost was not recorded for the
// window, the response says notAvailable — no estimates.
//
//   GET ?from=<ISO date>&to=<ISO date>  (defaults to the last 30 days)
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getProviderSpendSeparation } from '@/lib/billing/credit-transparency';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const from = searchParams.get('from') || undefined;
      const to = searchParams.get('to') || undefined;

      const separation = await getProviderSpendSeparation({
        userId: user.id,
        from,
        to,
      });
      return NextResponse.json(separation);
    } catch (error) {
      console.error('[ProviderSpend] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to load provider spend separation' },
        { status: 500 }
      );
    }
  });
}
