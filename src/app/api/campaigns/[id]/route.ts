// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH /api/campaigns/[id] (NEW-11 S4, #256)
// GET returns the campaign + parsed steps + membership count (read
// for all workspace members). PATCH updates name/description/
// entrySegmentId/steps (draft-only) and drives status transitions
// via { action: 'activate' | 'pause' | 'resume' | 'archive' } —
// owner/admin DDL only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getCampaign, updateCampaign, type CampaignStepInput } from '@/lib/marketing-automation/campaign-service';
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

    const result = await getCampaign({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      campaign: result.campaign,
      steps: result.steps,
      membershipCount: result.membershipCount,
      actorRole: actor.actorRole,
    });
  });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    const { id } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await updateCampaign({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      name: typeof body.name === 'string' ? body.name : undefined,
      description:
        body.description === undefined ? undefined : typeof body.description === 'string' ? body.description : null,
      entrySegmentId:
        body.entrySegmentId === undefined
          ? undefined
          : body.entrySegmentId === null || body.entrySegmentId === ''
            ? null
            : typeof body.entrySegmentId === 'string'
              ? body.entrySegmentId
              : '',
      steps: body.steps === undefined ? undefined : ((Array.isArray(body.steps) ? body.steps : []) as CampaignStepInput[]),
      action: typeof body.action === 'string' ? body.action : undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ campaign: result.campaign, stepsChanged: result.stepsChanged });
  });
}
