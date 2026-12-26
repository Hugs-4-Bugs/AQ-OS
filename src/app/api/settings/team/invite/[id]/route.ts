// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Settings: Revoke Team Invitation API Route
// DELETE /api/settings/team/invite/[id] — Revoke/cancel invitation
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireAuth, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { deletePendingWorkspaceInvitation } from '@/lib/workspace-invitation-transaction';
import { recordAuditEvent } from '@/lib/security/audit-chain';

// DELETE /api/settings/team/invite/[id] - Revoke a pending invitation
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireAuth(request);
    const ip = getClientIp(request);
    const ua = getUserAgent(request);
    const { id } = await params;

    if (!id) {
      return NextResponse.json({ error: 'Invitation ID is required' }, { status: 400 });
    }

    // Find the invitation
    const invitation = await db.orgInvitation.findUnique({
      where: { id },
    });

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
    }

    // RBAC: only an active workspace owner/admin can revoke an invitation
    const membership = await db.orgMember.findFirst({
      where: { userId: user.id, orgId: invitation.orgId, status: 'active' },
    });

    const isOrgAdmin = membership && ['owner', 'admin'].includes(membership.role);

    if (!isOrgAdmin) {
      return NextResponse.json(
        { error: 'Only active workspace owners and admins can revoke invitations' },
        { status: 403 }
      );
    }

    // The epoch acceptedAt sentinel is expired, not accepted; it remains
    // removable and has already released its seat reservation.
    if (invitation.acceptedAt && invitation.acceptedAt.getTime() !== 0) {
      return NextResponse.json(
        { error: 'Cannot revoke an already accepted invitation' },
        { status: 400 }
      );
    }

    // Delete the invitation
    await db.$transaction(async (tx) => {
      await assertActiveWorkspaceAdmin(tx, invitation.orgId, user.id);
      await deletePendingWorkspaceInvitation(tx, id, invitation.orgId);
      await recordAuditEvent({
        actorId: user.id,
        action: 'invite_revoked',
        resource: 'org_invitation',
        resourceId: id,
        details: { invitationId: id, email: invitation.email, orgId: invitation.orgId },
        ipAddress: ip,
        userAgent: ua,
      }, tx);
    });

    return NextResponse.json({ success: true, message: 'Invitation revoked' });
  } catch (error) {
    if (error instanceof Error && error.message === 'INVITATION_NOT_PENDING') {
      return NextResponse.json({ error: 'Invitation is no longer pending or has already been accepted' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
      return NextResponse.json({ error: 'Only active workspace owners and admins can revoke invitations' }, { status: 403 });
    }
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json({ error: error.message }, { status: (error as { statusCode: number }).statusCode });
    }
    console.error('Error revoking invitation:', error);
    return NextResponse.json({ error: 'Failed to revoke invitation' }, { status: 500 });
  }
}
