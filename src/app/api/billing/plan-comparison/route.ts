// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/billing/plan-comparison (NEW-10, issue #216)
// ═══════════════════════════════════════════════════════════════════
//
// Accurate plan comparison. Every value is imported from existing
// approved constants; `sources` records where each came from and
// `notConfigured` lists every gap honestly.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getPlanComparison } from '@/lib/billing/plan-catalog';

export async function GET(request: NextRequest) {
  return withAuth(request, async () => {
    try {
      const comparison = getPlanComparison();
      return NextResponse.json(comparison);
    } catch (error) {
      console.error('[PlanComparison] GET failed:', error);
      return NextResponse.json(
        { error: 'Failed to build plan comparison' },
        { status: 500 }
      );
    }
  });
}
