// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/social/external-actions/[actionId]/execute
// (NEW-03, issue #230)
//
// THE EXECUTION CHOKE POINT (W4-A): an approved action publishes for
// REAL through the user's OWN connected provider account (LinkedIn
// Posts API / Instagram two-step media publish) with MessageDelivery
// tracking, bounded retries, duplicate prevention and a full audit
// chain. Without a connection — or when the provider app is not
// configured/approved — execution refuses honestly with the precise
// blocker (SOCIAL_PUBLISHING_BLOCKER / provider-config blocker) and
// a fake 'executed' is NEVER produced; the draft library's manual
// hand-off remains the documented fallback.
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
