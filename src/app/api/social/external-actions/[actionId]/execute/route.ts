// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/social/external-actions/[actionId]/execute
// (NEW-03, issue #230)
//
// THE EXECUTION CHOKE POINT — and the HONEST REFUSAL: AcquisitionOS
// has no LinkedIn/Instagram API access, so an approved action is
// executed as status 'refused' with SOCIAL_PUBLISHING_BLOCKER as the
// refusalReason, an honest outcome JSON { executed:false,
// apiAccessAvailable:false, handoffPath }, and executedAt NULL.
// A fake 'executed' is NEVER produced; the supported path remains
// the draft library's manual hand-off.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { executeExternalAction } from '@/lib/social/external-action-service';

type RouteContext = { params: Promise<{ actionId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { actionId } = await context.params;
    const result = await executeExternalAction({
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
