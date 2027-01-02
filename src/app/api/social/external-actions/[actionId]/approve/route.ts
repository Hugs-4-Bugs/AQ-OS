// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/social/external-actions/[actionId]/approve
// (NEW-03, issue #230)
//
// The HUMAN APPROVAL GATE: pending_approval→approved. Owner/admin
// only. The approver identity comes from the session actor — the
// endpoint accepts NO approver parameter, so a request body can
// never set or spoof it.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { approveExternalAction } from '@/lib/social/external-action-service';

type RouteContext = { params: Promise<{ actionId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { actionId } = await context.params;
    const result = await approveExternalAction({
      user: { id: user.id, orgId: user.orgId },
      actionId,
    });
    if (!result.ok) {
      const status =
        result.code === 'not_found' ? 404 : result.code === 'forbidden' ? 403 : result.code === 'conflict' ? 409 : 400;
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status }
      );
    }
    return NextResponse.json(result);
  });
}
