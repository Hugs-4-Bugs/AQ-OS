// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/campaigns/[id]/enroll (NEW-11 S4, #256)
// Evaluates the campaign's entry segment (bounded scan) and creates
// memberships — idempotent per (campaign, record). Owner/admin only
// (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { enrollMembers } from '@/lib/marketing-automation/campaign-service';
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

    const result = await enrollMembers({
      campaignId: id,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      enrolled: result.enrolled,
      skippedExisting: result.skippedExisting,
      matched: result.matched,
    });
  });
}
