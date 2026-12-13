// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Team Invitation API
// GET: Get invitation details (public — no auth required)
// POST: Accept invitation (requires auth)
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { acceptInvitation } from '@/lib/invite-lifecycle-service';
import { logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';
import { getInvitationAcceptanceHttpError } from '@/lib/invitation-http-error';

/** GET /api/team/invite/[token] — Get invitation details (public) */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params;

    const invitation = await db.orgInvitation.findUnique({
      where: { token },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            logo: true,
          },
        },
        inviter: {
          select: {
            name: true,
            email: true,
          },
        },
      },
    });

    if (!invitation) {
      return NextResponse.json(
        { error: 'Invitation not found' },
        { status: 404 }
      );
    }

    if (invitation.acceptedAt?.getTime() === 0) {
      return NextResponse.json({ error: 'Invitation has expired', expired: true }, { status: 410 });
    }
    if (invitation.acceptedAt) {
      return NextResponse.json(
        { error: 'Invitation has already been accepted', alreadyAccepted: true },
        { status: 410 }
      );
    }

    if (invitation.expiresAt <= new Date()) {
      await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
      return NextResponse.json(
        { error: 'Invitation has expired', expired: true },
        { status: 410 }
      );
    }

    return NextResponse.json({
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        organization: invitation.organization,
        inviter: invitation.inviter,
      },
    });
  } catch (error) {
    console.error('Error fetching invitation:', error);
    return NextResponse.json(
      { error: 'Failed to fetch invitation' },
      { status: 500 }
    );
  }
}

/** POST /api/team/invite/[token] — Accept invitation (requires auth) */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { token } = await params;

      const invitation = await db.orgInvitation.findUnique({
        where: { token },
      });

      if (!invitation) {
        return NextResponse.json(
          { error: 'Invitation not found' },
          { status: 404 }
        );
      }

      if (invitation.acceptedAt?.getTime() === 0) {
        return NextResponse.json({ error: 'Invitation has expired' }, { status: 410 });
      }
      if (invitation.acceptedAt) {
        return NextResponse.json(
          { error: 'Invitation has already been accepted' },
          { status: 410 }
        );
      }

      if (invitation.expiresAt <= new Date()) {
        await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
        return NextResponse.json(
          { error: 'Invitation has expired' },
          { status: 410 }
        );
      }

      // ACCOUNT ISOLATION: the accepting user's email must MATCH the
      // invited email. Without this check, any authenticated user holding
      // the token (leaked, brute-forced or resent by a compromised route)
      // could join an organization they were never invited to.
      const normalizedUserEmail = user.email.toLowerCase().trim();
      const normalizedInviteEmail = invitation.email.toLowerCase().trim();
      if (normalizedUserEmail !== normalizedInviteEmail) {
        return NextResponse.json(
          { error: 'This invitation was issued to a different email address' },
          { status: 403 }
        );
      }

      // Use the shared acceptance service so all invitation entry points
      // enforce the same email, seat-reservation, replay and membership rules.
      await acceptInvitation(token, user.id);
      await logAuthEvent({ userId: user.id, action: 'workspace_invitation_accepted', details: JSON.stringify({ orgId: invitation.orgId, invitationId: invitation.id }), ipAddress: getClientIp(request), userAgent: getUserAgent(request), resource: 'org_invitation', resourceId: invitation.id });

      return NextResponse.json({
        message: 'Invitation accepted successfully',
        orgId: invitation.orgId,
        role: invitation.role,
      });
    } catch (error) {
      const mappedError = getInvitationAcceptanceHttpError(error);
      if (mappedError) {
        return NextResponse.json({ error: mappedError.message }, { status: mappedError.status });
      }
      console.error('Error accepting invitation:', error);
      return NextResponse.json(
        { error: 'Failed to accept invitation' },
        { status: 500 }
      );
    }
  });
}
