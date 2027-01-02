// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/campaigns/[id]/memberships (NEW-11 S4, #256)
// Bounded membership listing for a campaign — read for all workspace
// members. Supports ?status=, ?limit= (≤100), ?offset=.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { listMemberships } from '@/lib/marketing-automation/campaign-service';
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

    const search = new URL(request.url).searchParams;
    const result = await listMemberships({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      status: search.get('status') ?? undefined,
      limit: search.get('limit') ?? undefined,
      offset: search.get('offset') ?? undefined,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      memberships: result.memberships,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
    });
  });
}
