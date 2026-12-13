import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import crypto from 'crypto';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';
import { expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';
import { sendInviteEmail } from '@/lib/invite-lifecycle-service';
import { normalizeInvitationEmail } from '@/lib/invitation-recipient-guard';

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

    const body = await request.json();
    const { email, role } = body;
    const orgId = authUser.orgId;

    if (!orgId) {
      return NextResponse.json({ error: 'You are not part of an organization' }, { status: 403 });
    }
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 });
    }
    if (typeof role !== 'string' || !['admin', 'member', 'viewer'].includes(role)) {
      return NextResponse.json({ error: 'Valid role is required (admin, member, viewer)' }, { status: 400 });
    }
    const normalizedEmail = normalizeInvitationEmail(email);

    // Verify the user belongs to this org
    const membership = await db.orgMember.findFirst({
      where: { orgId, userId: authUser.id, status: 'active' },
    });

    if (!membership) {
      return NextResponse.json(
        { error: 'You are not a member of this organization' },
        { status: 403 }
      );
    }

    // Only admin/owner can invite
    if (!['owner', 'admin'].includes(membership.role)) {
      return NextResponse.json(
        { error: 'Only owners and admins can send invitations' },
        { status: 403 }
      );
    }

    // Check for existing pending invitation
    const existingInvitation = await db.orgInvitation.findFirst({
      where: {
        orgId,
        email: normalizedEmail,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
    });

    if (existingInvitation) {
      return NextResponse.json(
        { error: 'A pending invitation already exists for this email' },
        { status: 409 }
      );
    }

    // Check if user is already a member
    const existingMember = await db.user.findUnique({
      where: { email: normalizedEmail },
      include: { organizations: { where: { orgId, status: { in: ['active', 'suspended'] } } } },
    });

    if (existingMember && existingMember.organizations.length > 0) {
      return NextResponse.json(
        { error: 'This user is already a member of the organization' },
        { status: 409 }
      );
    }

    // Generate unique token and set 7-day expiry
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const invitation = await db.$transaction(async (tx) => {
      await assertActiveWorkspaceAdmin(tx, orgId, authUser.id);
      const organization = await tx.organization.findUnique({
        where: { id: orgId },
        select: { id: true, seatLimit: true },
      });
      if (!organization) throw new Error('WORKSPACE_NOT_FOUND');

      const existingMembers = await tx.orgMember.findMany({
        where: { orgId, status: { in: ['active', 'suspended'] } },
        select: { user: { select: { email: true } } },
      });
      if (existingMembers.some((member) => normalizeInvitationEmail(member.user.email) === normalizedEmail)) {
        throw new Error('MEMBER_ALREADY_EXISTS');
      }

      const pendingInvitations = await tx.orgInvitation.findMany({
        where: { orgId, acceptedAt: null, expiresAt: { gt: new Date() } },
        select: { email: true },
      });
      if (pendingInvitations.some((invite) => normalizeInvitationEmail(invite.email) === normalizedEmail)) {
        throw new Error('INVITATION_ALREADY_EXISTS');
      }

      const expiredInvites = await tx.orgInvitation.findMany({
        where: { orgId, acceptedAt: null, expiresAt: { lte: new Date() }, seatReserved: true },
        select: { id: true },
      });
      for (const expired of expiredInvites) {
        await expireWorkspaceInvitationIfDue(tx, expired.id, orgId);
      }

      await reserveWorkspaceSeat(tx, orgId, organization.seatLimit);

      return tx.orgInvitation.create({
        data: { orgId, email: normalizedEmail, role, token, invitedBy: authUser.id, expiresAt, seatReserved: true },
      });
    });

    await logAuthEvent({
      userId: authUser.id,
      action: 'workspace_invitation_created',
      details: JSON.stringify({ orgId, invitationId: invitation.id, email: invitation.email, role: invitation.role }),
      ipAddress: getClientIp(request),
      userAgent: getUserAgent(request),
      resource: 'org_invitation',
      resourceId: invitation.id,
    });

    const delivery = await sendInviteEmail(invitation.id);
    return NextResponse.json(
      {
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
          createdAt: invitation.createdAt,
        },
        emailSent: delivery.sent,
      },
      { status: delivery.sent ? 201 : 502 }
    );
  } catch (error) {
    if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
      return NextResponse.json({ error: 'Only active workspace owners and admins can send invitations' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
      return NextResponse.json({ error: 'Workspace seat limit reached', code: 'WORKSPACE_SEAT_LIMIT_REACHED' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'MEMBER_ALREADY_EXISTS') {
      return NextResponse.json({ error: 'This user is already a member of the organization' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'INVITATION_ALREADY_EXISTS') {
      return NextResponse.json({ error: 'A pending invitation already exists for this email' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND') {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
    }
    console.error('Create team invitation error:', error);
    return NextResponse.json(
      { error: 'Failed to create team invitation' },
      { status: 500 }
    );
  }
}
