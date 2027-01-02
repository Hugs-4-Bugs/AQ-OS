// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/campaigns (NEW-11 S4, issue #256)
// GET lists the workspace's campaigns (with parsed steps — read for
// all workspace members). POST creates a campaign — owner/admin DDL
// only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  createCampaign,
  listCampaigns,
  type CampaignStepInput,
} from '@/lib/marketing-automation/campaign-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const status = new URL(request.url).searchParams.get('status') ?? undefined;
    const result = await listCampaigns({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      status: status ?? undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      campaigns: result.campaigns,
      actorRole: actor.actorRole,
      scope: actor.scope.orgId ? 'workspace' : 'personal',
    });
  });
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }

    const result = await createCampaign({
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : null,
      entrySegmentId:
        body.entrySegmentId === null || body.entrySegmentId === undefined
          ? null
          : typeof body.entrySegmentId === 'string'
            ? body.entrySegmentId
            : '',
      // Every entry is re-validated honestly inside the service.
      steps: (Array.isArray(body.steps) ? body.steps : []) as CampaignStepInput[],
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ campaign: result.campaign }, { status: 201 });
  });
}
