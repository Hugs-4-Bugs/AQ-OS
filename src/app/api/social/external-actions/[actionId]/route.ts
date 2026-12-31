// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/social/external-actions/[actionId]
// (NEW-03, issue #230)
//
// One tenant-scoped external action record. Read-only: approval and
// execution live under /approve and /execute. An 'executed' status
// cannot exist today — execution refuses honestly (no platform API
// access; see SOCIAL_PUBLISHING_BLOCKER).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getExternalAction } from '@/lib/social/external-action-service';

type RouteContext = { params: Promise<{ actionId: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { actionId } = await context.params;
    const result = await getExternalAction({
      user: { id: user.id, orgId: user.orgId },
      actionId,
    });
    if (!result.ok) {
      const status = result.code === 'not_found' ? 404 : result.code === 'forbidden' ? 403 : 400;
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status }
      );
    }
    return NextResponse.json(result);
  });
}
