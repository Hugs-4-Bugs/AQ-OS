// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/campaigns/[id]/advance (NEW-11 S4, #256)
//
// THE ENGINE — explicit invocation. There is NO background scheduler
// yet: waits only elapse when this endpoint is called after the wait
// window, and approval gates always park for a human. This is the
// honest v1 boundary (documented in the service header as well).
//
// Optional body overrides for the engine-level frequency cap:
//   { maxOutboundStepsPerContactPerWindow?: number, windowDays?: number }
// Owner/admin only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { advanceCampaign } from '@/lib/marketing-automation/campaign-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      body = {}; // An empty/absent body is fine for this endpoint.
    }

    const capOverride =
      typeof body.maxOutboundStepsPerContactPerWindow === 'number'
        ? body.maxOutboundStepsPerContactPerWindow
        : undefined;
    const windowOverride = typeof body.windowDays === 'number' ? body.windowDays : undefined;

    const result = await advanceCampaign({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      opts: {
        maxOutboundStepsPerContactPerWindow: capOverride,
        windowDays: windowOverride,
      },
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ report: result.report });
  });
}
