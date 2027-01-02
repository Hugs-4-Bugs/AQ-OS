// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/credits/consumption (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Remaining balance + bounded, paged consumption history for the
// authenticated user (CreditsLedger-backed).
//
// NOTE: this is a NEW subroute. The task brief listed
// /api/credits/history — but that route already exists (page-based,
// usage-service backed) and existing routes must not be modified, so
// this package adds /api/credits/consumption alongside it with
// ?limit&offset semantics.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getConsumptionHistory,
  getCreditBalance,
  HISTORY_MAX_LIMIT,
} from '@/lib/billing/credit-transparency';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const limitParam = parseInt(searchParams.get('limit') || '', 10);
      const offsetParam = parseInt(searchParams.get('offset') || '', 10);

      const [balance, history] = await Promise.all([
        getCreditBalance(user.id),
        getConsumptionHistory({
          userId: user.id,
          orgId: user.orgId ?? null,
          limit: isNaN(limitParam) ? undefined : limitParam,
          offset: isNaN(offsetParam) ? undefined : offsetParam,
        }),
      ]);

      return NextResponse.json({
        balance,
        history,
        bounds: { maxLimit: HISTORY_MAX_LIMIT },
      });
    } catch (error) {
      console.error('[CreditsConsumption] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to load credit consumption' },
        { status: 500 }
      );
    }
  });
}
