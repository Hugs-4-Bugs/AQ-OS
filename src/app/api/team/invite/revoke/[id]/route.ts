// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Revoke Invitation API
// DELETE: Revoke a pending invitation
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';

/** DELETE /api/team/invite/revoke/[id] — Revoke a pending invitation */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withPermission(request, 'team:write', async (user) => {
    try {
      const { id } = await params;

      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of an organization' },
          { status: 400 }
        );
      }

      const invitation = await db.orgInvitation.findFirst({
        where: { id, orgId: user.orgId, acceptedAt: null },
      });

      if (!invitation) {
        return NextResponse.json(
          { error: 'Invitation not found or already accepted' },
          { status: 404 }
        );
      }

      await db.$transaction(async (tx) => {
        await assertActiveWorkspaceAdmin(tx, user.orgId!, user.id);
        const released = await tx.orgInvitation.updateMany({
          where: { id, acceptedAt: null, seatReserved: true },
          data: { seatReserved: false },
        });
        if (released.count === 1) {
          await tx.organization.updateMany({
            where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
            data: { seatsReserved: { decrement: 1 } },
          });
        }
        await tx.orgInvitation.delete({ where: { id } });
      });

      await logAuthEvent({ userId: user.id, action: 'workspace_invitation_revoked', details: JSON.stringify({ invitationId: id, orgId: user.orgId }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: id });

      return NextResponse.json({
        message: 'Invitation revoked successfully',
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can revoke invitations' }, { status: 403 });
      }
      console.error('Error revoking invitation:', error);
      return NextResponse.json(
        { error: 'Failed to revoke invitation' },
        { status: 500 }
      );
    }
  });
}
