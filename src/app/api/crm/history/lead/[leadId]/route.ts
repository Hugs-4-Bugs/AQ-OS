// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/crm/history/lead/[leadId] (NEW-05, issue #236)
// Append-only stage history for one lead: LeadStageHistory (authoritative
// from this version forward) merged with the earlier LeadActivity
// stage_change entries, plus the honest coverage note. Add
// ?include=activity to also get the raw LeadActivity timeline.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getLeadStageHistory, getLeadActivityHistory } from '@/lib/crm/crm-history-service';

type RouteContext = { params: Promise<{ leadId: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { leadId } = await context.params;
    const actor = { userId: user.id, orgId: user.orgId };

    const result = await getLeadStageHistory({ leadId, actor });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }

    const payload: Record<string, unknown> = {
      leadId: result.leadId,
      history: result.history,
      sources: result.sources,
      coverageNote: result.coverageNote,
    };

    const includeActivity = new URL(request.url).searchParams.get('include') === 'activity';
    if (includeActivity) {
      const activity = await getLeadActivityHistory({ leadId, actor });
      if (!activity.ok) {
        const status = activity.code === 'not_found' ? 404 : 400;
        return NextResponse.json({ error: activity.error, code: activity.code }, { status });
      }
      payload.activity = {
        entries: activity.entries,
        sources: activity.sources,
        coverageNote: activity.coverageNote,
      };
    }

    return NextResponse.json(payload);
  });
}
