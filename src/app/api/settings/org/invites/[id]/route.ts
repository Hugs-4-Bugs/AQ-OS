import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { revokeInvitation, changeInviteRole, sendInviteEmail, acceptInvitation, type InviteRole } from '@/lib/invite-lifecycle-service';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { deletePendingWorkspaceInvitation } from '@/lib/workspace-invitation-transaction';
import { toSafeWorkspaceInvitation } from '@/lib/workspace-invitation-presenter';

// ═══════════════════════════════════════════════════════════════════
// GET /api/settings/org/invites/[id] — Get invitation details
// POST /api/settings/org/invites/[id] — Accept/revoke/resend invitation
// DELETE /api/settings/org/invites/[id] — Delete invitation
// ═══════════════════════════════════════════════════════════════════

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    const { id } = await params;

    const invitation = await db.orgInvitation.findUnique({
      where: { id },
      include: {
        organization: {
          select: { id: true, name: true },
        },
      },
    });

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
    }

    // Check if user belongs to the same org
    if (authUser.orgId !== invitation.orgId) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    // ACCOUNT ISOLATION: only org owner/admin may read invitation details —
    // and the join token is NEVER returned by this endpoint. The token is
    // the credential that accepts the invitation; exposing it to any member
    // would let them bypass the approval flow (see POST /resend which
    // already enforces the same membership check). Members GET 403.
    const callerMembership = await db.orgMember.findFirst({
      where: { orgId: invitation.orgId, userId: authUser.id, status: 'active', role: { in: ['owner', 'admin'] } },
      select: { id: true },
    });
    if (!callerMembership) {
      return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
    }

    // Determine status
    let status = 'sent';
    if (invitation.acceptedAt && invitation.acceptedAt.getTime() === 0) {
      status = 'expired';
    } else if (invitation.acceptedAt) {
      status = 'accepted';
    } else if (invitation.expiresAt < new Date()) {
      status = 'expired';
    }

    // Get inviter name
    const inviter = await db.user.findUnique({
      where: { id: invitation.invitedBy },
      select: { name: true, email: true },
    });

    return NextResponse.json({
      invitation: {
        id: invitation.id,
        orgId: invitation.orgId,
        orgName: invitation.organization.name,
        email: invitation.email,
        role: invitation.role,
        // token intentionally omitted — delivered only via the invite email.
        invitedBy: invitation.invitedBy,
        inviterName: inviter?.name || inviter?.email || 'Unknown',
        status,
        expiresAt: invitation.expiresAt,
        acceptedAt: invitation.acceptedAt && invitation.acceptedAt.getTime() === 0 ? null : invitation.acceptedAt,
        createdAt: invitation.createdAt,
      },
    });
  } catch (error) {
    console.error('Get invitation error:', error);
    return NextResponse.json(
      { error: 'Failed to fetch invitation' },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    const { id } = await params;
    const body = await request.json();
    const action = body.action as string;

    if (!action) {
      return NextResponse.json({ error: 'Action is required (accept, revoke, resend, changeRole)' }, { status: 400 });
    }

    switch (action) {
      case 'accept': {
        // User accepting the invitation via magic link
        const token = body.token as string;
        if (!token) {
          return NextResponse.json({ error: 'Token is required for acceptance' }, { status: 400 });
        }

        const invitation = await acceptInvitation(token, authUser.id);
        await logAuthEvent({ userId: authUser.id, action: 'workspace_invitation_accepted', details: JSON.stringify({ orgId: invitation.orgId, invitationId: invitation.id }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: invitation.id });
        return NextResponse.json({ invitation: toSafeWorkspaceInvitation(invitation), message: 'Invitation accepted successfully' });
      }

      case 'revoke': {
        // Admin/owner revoking the invitation
        await revokeInvitation(id, authUser.id);
        await logAuthEvent({ userId: authUser.id, action: 'workspace_invitation_revoked', details: JSON.stringify({ invitationId: id }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: id });
        return NextResponse.json({ message: 'Invitation revoked successfully' });
      }

      case 'resend': {
        // Admin/owner resending the invitation email
        // ACCOUNT ISOLATION: the caller must be an owner/admin of the
        // invitation's org, and the magic-link token (a bearer credential
        // to join the org) is NEVER returned to the client — it is
        // delivered to the invitee's email address only.
        try {
          const invitation = await db.orgInvitation.findUnique({
            where: { id },
            select: { orgId: true },
          });
          if (!invitation) {
            return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
          }
          const callerMembership = await db.orgMember.findFirst({
            where: { orgId: invitation.orgId, userId: authUser.id, status: 'active', role: { in: ['owner', 'admin'] } },
            select: { id: true },
          });
          if (!callerMembership) {
            return NextResponse.json({ error: 'Not authorized' }, { status: 403 });
          }
          const result = await sendInviteEmail(id);
          if (!result.sent) {
            return NextResponse.json({ error: 'Invitation exists, but email delivery failed' }, { status: 502 });
          }
          await logAuthEvent({ userId: authUser.id, action: 'workspace_invitation_resent', details: JSON.stringify({ invitationId: id, orgId: invitation.orgId }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: id });
          return NextResponse.json({ message: 'Invitation email delivered', sent: true });
        } catch (e) {
          return NextResponse.json(
            { error: e instanceof Error ? e.message : 'Failed to resend invitation' },
            { status: 400 }
          );
        }
      }

      case 'changeRole': {
        // Admin/owner changing the role before acceptance
        const newRole = body.role as InviteRole;
        if (!newRole || !['admin', 'member', 'viewer'].includes(newRole)) {
          return NextResponse.json({ error: 'Valid role is required (admin, member, viewer)' }, { status: 400 });
        }

        const invitation = await changeInviteRole(id, newRole, authUser.id);
        await logAuthEvent({ userId: authUser.id, action: 'workspace_invitation_role_changed', details: JSON.stringify({ invitationId: id, role: newRole }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: id });
        return NextResponse.json({ invitation: toSafeWorkspaceInvitation(invitation), message: `Role changed to ${newRole}` });
      }

      default:
        return NextResponse.json(
          { error: 'Invalid action. Use: accept, revoke, resend, or changeRole' },
          { status: 400 }
        );
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'INVITATION_NOT_PENDING') {
      return NextResponse.json({ error: 'Invitation is no longer pending or has already been accepted' }, { status: 409 });
    }
    if (error instanceof Error) {
      if (error.message === 'INVITATION_EMAIL_MISMATCH' || error.message === 'INVITATION_EMAIL_NOT_VERIFIED') {
        return NextResponse.json({ error: 'The signed-in account must have a verified email matching the invitation recipient' }, { status: 403 });
      }
      if (error.message === 'INVALID_INVITATION_ROLE') {
        return NextResponse.json({ error: 'Invitation contains an invalid workspace role' }, { status: 409 });
      }
            if (error.message === 'INVITATION_ACCEPTING_USER_NOT_FOUND') {
        return NextResponse.json({ error: 'Authenticated account not found' }, { status: 401 });
      }
      if (error.message.includes('not found') || error.message.includes('already') || error.message.includes('expired') || error.message.includes('Only organization') || error.message.includes('Cannot')) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }
    console.error('Invitation action error:', error);
    return NextResponse.json(
      { error: 'Failed to process invitation action' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    const { id } = await params;

    // Check if invitation exists and belongs to user's org
    const invitation = await db.orgInvitation.findUnique({
      where: { id },
    });

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
    }

    if (invitation.orgId !== authUser.orgId) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    // Check permission
    const membership = await db.orgMember.findFirst({
      where: { orgId: invitation.orgId, userId: authUser.id, status: 'active' },
    });

    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      return NextResponse.json(
        { error: 'Only organization owners and admins can delete invitations' },
        { status: 403 }
      );
    }

    await db.$transaction(async (tx) => {
      await assertActiveWorkspaceAdmin(tx, invitation.orgId, authUser.id);
      await deletePendingWorkspaceInvitation(tx, id, invitation.orgId);
    });

    await logAuthEvent({ userId: authUser.id, action: 'workspace_invitation_deleted', details: JSON.stringify({ invitationId: id, orgId: invitation.orgId }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: id });
    return NextResponse.json({ message: 'Invitation deleted successfully' });
  } catch (error) {
    if (error instanceof Error && error.message === 'INVITATION_NOT_PENDING') {
      return NextResponse.json({ error: 'Invitation is no longer pending or has already been accepted' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
      return NextResponse.json({ error: 'Only active workspace owners and admins can delete invitations' }, { status: 403 });
    }
    console.error('Delete invitation error:', error);
    return NextResponse.json(
      { error: 'Failed to delete invitation' },
      { status: 500 }
    );
  }
}
