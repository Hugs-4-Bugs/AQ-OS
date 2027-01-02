// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/crm/history/pipeline (NEW-05, issue #236)
// Pipeline auditability report: per-stage entered/exited/currentCount/
// avgDaysInStage, from→to transition counts, top sources, by-owner
// grouping and the honest by-campaign unavailability note.
// Optional ?days=30 (default 30, max 365) bounds the scanned window.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getPipelineHistoryReport } from '@/lib/crm/crm-history-service';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const url = new URL(request.url);
    const rawDays = url.searchParams.get('days');
    const days = rawDays === null ? undefined : Number(rawDays);

    const result = await getPipelineHistoryReport({
      actor: { userId: user.id, orgId: user.orgId },
      range: days === undefined || Number.isNaN(days) ? undefined : { days },
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }

    return NextResponse.json({ report: result.report });
  });
}
