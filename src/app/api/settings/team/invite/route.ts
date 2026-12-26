import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { createInvitation, sendInviteEmail } from '@/lib/invite-lifecycle-service';
import { toSafeWorkspaceInvitation } from '@/lib/workspace-invitation-presenter';

export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    if (!authUser.orgId) {
      return NextResponse.json({ invitations: [] });
    }

    const callerMembership = await db.orgMember.findFirst({
      where: { orgId: authUser.orgId, userId: authUser.id, status: 'active' },
    });
    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      return NextResponse.json({ error: 'Only workspace owners and admins can view invitations' }, { status: 403 });
    }

    const invitations = await db.orgInvitation.findMany({
      where: { orgId: authUser.orgId },
      include: {
        inviter: {
          select: { id: true, name: true, email: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return NextResponse.json({
      invitations: invitations.map((inv) => ({
        id: inv.id,
        email: inv.email,
        role: inv.role,
        invitedBy: inv.inviter,
        expiresAt: inv.expiresAt,
        acceptedAt: inv.acceptedAt,
        createdAt: inv.createdAt,
      })),
    });
  } catch (error) {
    console.error('Get team invitations error:', error);
    return NextResponse.json(
      { error: 'Failed to fetch team invitations' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }
    if (!authUser.orgId) {
      return NextResponse.json({ error: 'You are not part of an organization' }, { status: 403 });
    }

    const body = await request.json();
    const { email, role } = body;
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 });
    }
    if (typeof role !== 'string' || !['admin', 'member', 'viewer'].includes(role)) {
      return NextResponse.json({ error: 'Valid role is required (admin, member, viewer)' }, { status: 400 });
    }

    // Use the shared lifecycle service so role checks, normalized membership
    // checks, seat reservation and the audit event share one transaction.
    const invitation = await createInvitation({
      orgId: authUser.orgId,
      email,
      role: role as 'admin' | 'member' | 'viewer',
      invitedBy: authUser.id,
      ipAddress: getClientIp(request),
      userAgent: getUserAgent(request),
    });
    let emailSent = false;
    try {
      const delivery = await sendInviteEmail(invitation.id);
      emailSent = delivery.sent;
    } catch (deliveryError) {
      console.error('Invitation email delivery failed after invitation commit:', deliveryError);
    }

    return NextResponse.json({
      invitation: toSafeWorkspaceInvitation(invitation),
      emailSent,
      message: emailSent ? 'Invitation email delivered' : 'Invitation created, but email delivery failed',
    }, { status: 201 });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes('Only organization owners and admins')) {
        return NextResponse.json({ error: 'Only active workspace owners and admins can send invitations' }, { status: 403 });
      }
      if (error.message.includes('Maximum pending invitations')) {
        return NextResponse.json({ error: error.message, code: 'INVITATION_LIMIT_REACHED' }, { status: 409 });
      }
      if (error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
        return NextResponse.json({ error: 'Workspace seat limit reached', code: 'WORKSPACE_SEAT_LIMIT_REACHED' }, { status: 409 });
      }
      if (error.message.includes('already a member') || error.message.includes('already exists')) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      if (error.message === 'Organization not found') {
        return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
      }
    }
    console.error('Create team invitation error:', error);
    return NextResponse.json({ error: 'Failed to create team invitation' }, { status: 500 });
  }
}
