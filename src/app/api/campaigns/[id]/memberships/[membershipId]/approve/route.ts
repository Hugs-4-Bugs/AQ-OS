// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/campaigns/[id]/memberships/[membershipId]/
// approve (NEW-11 S4, issue #256)
//
// Approves a membership parked in 'awaiting_approval' (approval_gate
// steps and email_draft/social_draft steps parked for a human) and
// advances it past the current step.
//
// The APPROVER IS THE SESSION ACTOR — never the request body. The
// service takes no approver input at all. Owner/admin only.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { approveStep } from '@/lib/marketing-automation/campaign-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; membershipId: string }> }
) {
  return withAuth(request, async (user) => {
    const { id, membershipId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await approveStep({
      campaignId: id,
      membershipId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({
      membership: result.membership,
      completed: result.completed,
      approverId: actor.actorId,
    });
  });
}
