import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { revokeInvitation, changeInviteRole, sendInviteEmail, acceptInvitation, InvitationError, type Invitation, type InviteRole } from '@/lib/invite-lifecycle-service';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { deletePendingWorkspaceInvitation } from '@/lib/workspace-invitation-transaction';
import { recordAuditEvent } from '@/lib/security/audit-chain';

// ═══════════════════════════════════════════════════════════════════
// Safe projection for service-returned invitation objects (the
// service already nulls the token; this keeps the response shape
// identical to toSafeWorkspaceInvitation for raw rows).
function toSafeServiceInvitation(invitation: Invitation) {
  return {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    createdAt: invitation.createdAt,
    expiresAt: invitation.expiresAt,
  };
}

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

        const result = await acceptInvitation(token, authUser.id, {
          ipAddress: getClientIp(request),
          userAgent: getUserAgent(request),
        });
        // The bearer token NEVER appears in the response — the invitation
        // has been consumed by its rightful recipient.
        return NextResponse.json({
          invitation: toSafeServiceInvitation(result.invitation),
          organization: result.organization,
          role: result.role,
          message: 'Invitation accepted successfully',
        });
      }

      case 'revoke': {
        // Admin/owner revoking the invitation
        await revokeInvitation(id, authUser.id, {
          ipAddress: getClientIp(request),
          userAgent: getUserAgent(request),
        });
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
          // `delivery` reports the provider outcome when a real delivery
          // was attempted; `sent` marks the credential handoff.
          const delivered = result.delivery ? result.delivery.sent : result.sent;
          if (!delivered) {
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

        const invitation = await changeInviteRole(id, newRole, authUser.id, {
          ipAddress: getClientIp(request),
          userAgent: getUserAgent(request),
        });
        return NextResponse.json({ invitation: toSafeServiceInvitation(invitation), message: `Role changed to ${newRole}` });
      }

      default:
        return NextResponse.json(
          { error: 'Invalid action. Use: accept, revoke, resend, or changeRole' },
          { status: 400 }
        );
    }
  } catch (error) {
    // Typed invitation errors carry their HTTP status (409 duplicate,
    // 403 email-mismatch/forbidden, 410 expired, 429 seat limit …).
    if (error instanceof InvitationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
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
      if (error.message.includes('Only organization owners and admins')) {
        return NextResponse.json({ error: 'Only active workspace owners and admins can manage invitations' }, { status: 403 });
      }
      if (error.message.includes('not found')) {
        return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
      }
      if (error.message.includes('already') || error.message.includes('expired') || error.message.includes('Cannot')) {
        return NextResponse.json({ error: error.message }, { status: 409 });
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
      await recordAuditEvent({
        actorId: authUser.id,
        action: 'workspace_invitation_deleted',
        resource: 'org_invitation',
        resourceId: id,
        details: { invitationId: id, orgId: invitation.orgId },
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      }, tx);
    });
    return NextResponse.json({ message: 'Invitation deleted successfully' });
  } catch (error) {
    if (error instanceof InvitationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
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
