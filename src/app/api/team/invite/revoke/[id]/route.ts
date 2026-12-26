// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Revoke Invitation API
// DELETE: Revoke a pending invitation
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withPermission } from '@/lib/auth-middleware';
import { getClientIp, getUserAgent } from '@/lib/auth';
import { revokeInvitation } from '@/lib/invite-lifecycle-service';

/** DELETE /api/team/invite/revoke/[id] — Revoke a pending invitation */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withPermission(request, 'team:write', async (user) => {
    try {
      const { id } = await params;
      await revokeInvitation(id, user.id, {
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      });

      return NextResponse.json({
        message: 'Invitation revoked successfully',
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'INVITATION_NOT_PENDING' || error.message === 'Cannot revoke an accepted invitation')
      ) {
        return NextResponse.json({ error: 'Invitation is no longer pending or has already been accepted' }, { status: 409 });
      }
      if (
        error instanceof Error &&
        (error.message === 'WORKSPACE_ADMIN_REQUIRED' || error.message.includes('Only organization owners and admins'))
      ) {
        return NextResponse.json({ error: 'Only active workspace owners and admins can revoke invitations' }, { status: 403 });
      }
      if (
        error instanceof Error &&
        (error.message === 'INVITATION_NOT_FOUND' || error.message === 'Invitation not found')
      ) {
        return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
      }
      console.error('Error revoking invitation:', error);
      return NextResponse.json(
        { error: 'Failed to revoke invitation' },
        { status: 500 }
      );
    }
  });
}
