// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/analytics/metrics/reconciliation (NEW-06, #240)
//
// Source-event reconciliation of AI usage events (AiUsageEvent) against
// recorded cost rows (AiCostRecord) for the caller's tenant. Session-
// authenticated with the insights:read permission (withPermission) —
// same permission path as the metrics report itself; NOT team-gated
// (the reconciliation is scoped to the caller's own userId because
// neither model carries an orgId column).
//
// Query params:
//   windowDays — 7-90 (default 30). Out-of-range values are rejected
//               with 400 — never silently clamped.
//
// Response: { windowDays, status, reconciliation, notes }. When the
// window contains more than 10,000 rows on either source the report
// comes back with status "too_large" and NULL counts — an honest
// refusal, never a partial reconciliation.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import {
  reconcileProviderSources,
  DEFAULT_RECONCILE_WINDOW_DAYS,
  MIN_RECONCILE_WINDOW_DAYS,
  MAX_RECONCILE_WINDOW_DAYS,
} from '@/lib/analytics/metrics/source-reconciliation';

export async function GET(request: NextRequest) {
  return withPermission(request, 'insights:read', async (user) => {
    try {
      const { searchParams } = new URL(request.url);
      const windowDaysParam = searchParams.get('windowDays');

      let windowDays = DEFAULT_RECONCILE_WINDOW_DAYS;
      if (windowDaysParam !== null && windowDaysParam.trim() !== '') {
        const parsed = Number.parseInt(windowDaysParam, 10);
        if (
          !Number.isFinite(parsed) ||
          parsed < MIN_RECONCILE_WINDOW_DAYS ||
          parsed > MAX_RECONCILE_WINDOW_DAYS
        ) {
          return NextResponse.json(
            {
              error: `Invalid "windowDays" — must be an integer between ${MIN_RECONCILE_WINDOW_DAYS} and ${MAX_RECONCILE_WINDOW_DAYS}.`,
            },
            { status: 400 }
          );
        }
        windowDays = parsed;
      }

      const reconciliation = await reconcileProviderSources({
        actor: { id: user.id, orgId: user.orgId },
        windowDays,
      });

      return NextResponse.json({
        windowDays,
        status: reconciliation.status,
        reconciliation,
        notes: reconciliation.notes,
      });
    } catch (error) {
      console.error('[GET /api/analytics/metrics/reconciliation] Error:', error);
      return NextResponse.json(
        { error: 'Failed to reconcile provider sources.' },
        { status: 500 }
      );
    }
  });
}
