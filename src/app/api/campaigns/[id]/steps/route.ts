// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/campaigns/[id]/steps (NEW-11 S4, #256)
// Ordered journey steps with parsed configs — read for all workspace
// members.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { listCampaignSteps } from '@/lib/marketing-automation/campaign-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await listCampaignSteps({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ steps: result.steps });
  });
}
