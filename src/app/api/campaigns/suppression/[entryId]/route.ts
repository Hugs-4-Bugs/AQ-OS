// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — DELETE /api/campaigns/suppression/[entryId]
// (NEW-11 S4, issue #256) — removes one suppression entry.
// Owner/admin only (enforced in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { removeSuppressionEntry } from '@/lib/marketing-automation/suppression-service';
import { resolveWorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { jsonError } from '@/lib/custom-objects/http';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ entryId: string }> }
) {
  return withAuth(request, async (user) => {
    const { entryId } = await params;
    const actor = await resolveWorkspaceActor(user);
    if (!actor.ok) return jsonError(actor.error, actor.code);

    const result = await removeSuppressionEntry({
      entryId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      actorId: actor.actorId,
      actorRole: actor.actorRole,
    });
    if (!result.ok) return jsonError(result.error, result.code);

    return NextResponse.json({ removed: true, contactRef: result.contactRef });
  });
}
