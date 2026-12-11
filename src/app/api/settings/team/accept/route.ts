// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Settings: Team Accept Invitation API Route
// POST /api/settings/team/accept — Accept team invitation
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { assertInvitationRecipient } from '@/lib/invitation-recipient-guard';
import { requireAuth, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';

// POST /api/settings/team/accept - Accept team invitation
export async function POST(request: NextRequest) {
  try {
    const user = await requireAuth(request);
    const ip = getClientIp(request);
    const ua = getUserAgent(request);

    const body = await request.json();
    const { token } = body;

    if (!token) {
      return NextResponse.json({ error: 'Invitation token is required' }, { status: 400 });
    }

    // Find the invitation
    const invitation = await db.orgInvitation.findUnique({
      where: { token },
      include: { organization: true },
    });

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
    }
    if (!['admin', 'member', 'viewer'].includes(invitation.role)) {
      return NextResponse.json({ error: 'Invitation contains an invalid workspace role' }, { status: 409 });
    }

    // Check if already accepted
    if (invitation.acceptedAt) {
      return NextResponse.json({ error: 'Invitation has already been accepted' }, { status: 400 });
    }

    // Check if expired
    if (invitation.expiresAt < new Date()) {
      if (invitation.seatReserved) {
        await db.$transaction(async (tx) => {
          const released = await tx.orgInvitation.updateMany({
            where: { id: invitation.id, acceptedAt: null, seatReserved: true },
            data: { seatReserved: false },
          });
          if (released.count === 1) {
            await tx.organization.updateMany({
              where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
              data: { seatsReserved: { decrement: 1 } },
            });
          }
        });
      }
      return NextResponse.json({ error: 'Invitation has expired' }, { status: 400 });
    }

    // Verify the authenticated account owns the invited address and has
    // completed email verification before consuming the invitation.
    const acceptingUser = await db.user.findUnique({
      where: { id: user.id },
      select: { email: true, emailVerified: true },
    });
    try {
      assertInvitationRecipient(acceptingUser, invitation.email);
    } catch {
      return NextResponse.json(
        { error: 'The signed-in account must have a verified email matching the invitation recipient' },
        { status: 403 }
      );
    }


    // Check if user already in an org
    const existingMembership = await db.orgMember.findFirst({
      where: { userId: user.id, status: 'active' },
    });

    if (existingMembership) {
      return NextResponse.json(
        { error: 'You already belong to an organization. Leave your current org first.' },
        { status: 400 }
      );
    }

    // Accept the invitation and consume its existing seat reservation in
    // one transaction. A conditional update prevents replay/concurrent
    // acceptance from creating duplicate memberships.
    const result = await db.$transaction(async (tx) => {
      // Re-check verification inside the acceptance transaction so a change
      // to account verification cannot race the membership/seat mutation.
      const transactionUser = await tx.user.findUnique({
        where: { id: user.id },
        select: { email: true, emailVerified: true },
      });
      assertInvitationRecipient(transactionUser, invitation.email);

      const activeMembership = await tx.orgMember.findFirst({
        where: { userId: user.id, status: 'active' },
        select: { id: true },
      });
      if (activeMembership) throw new Error('USER_ALREADY_IN_WORKSPACE');

      const claimed = await tx.orgInvitation.updateMany({
        where: {
          id: invitation.id,
          acceptedAt: null,
          expiresAt: { gt: new Date() },
          seatReserved: true,
        },
        data: { acceptedAt: new Date(), seatReserved: false },
      });
      if (claimed.count !== 1) {
        throw new Error('INVITATION_NO_LONGER_ACCEPTABLE');
      }

      const priorMembership = await tx.orgMember.findUnique({
        where: { orgId_userId: { orgId: invitation.orgId, userId: user.id } },
      });
      if (priorMembership) {
        if (priorMembership.status !== 'deactivated') {
          throw new Error('MEMBERSHIP_ALREADY_ACTIVE');
        }
        await tx.orgMember.update({
          where: { id: priorMembership.id },
          data: { role: invitation.role, status: 'active', joinedAt: new Date() },
        });
      } else {
        await tx.orgMember.create({
          data: {
            orgId: invitation.orgId,
            userId: user.id,
            role: invitation.role,
            status: 'active',
          },
        });
      }

      // Conditional user-row claim prevents two concurrent accepts from
      // attaching one identity to different workspaces.
      const workspaceClaim = await tx.user.updateMany({
        where: { id: user.id, OR: [{ orgId: null }, { orgId: invitation.orgId }] },
        data: { orgId: invitation.orgId },
      });
      if (workspaceClaim.count !== 1) throw new Error('USER_ALREADY_IN_WORKSPACE');

      return invitation.organization;
    });

    // Audit log
    await logAuthEvent({
      userId: user.id,
      action: 'invite_accepted',
      details: JSON.stringify({ orgId: invitation.orgId, orgName: result.name, role: invitation.role }),
      ipAddress: ip,
      userAgent: ua,
      resource: 'org_invitation',
      resourceId: invitation.id,
    });

    return NextResponse.json({
      success: true,
      organization: {
        id: result.id,
        name: result.name,
        logo: result.logo,
      },
      role: invitation.role,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'USER_ALREADY_IN_WORKSPACE') {
      return NextResponse.json({ error: 'This account already belongs to another workspace' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'MEMBERSHIP_ALREADY_ACTIVE') {
      return NextResponse.json({ error: 'This account already has an active workspace membership' }, { status: 409 });
    }
    if (error instanceof Error && error.message === 'INVITATION_NO_LONGER_ACCEPTABLE') {
      return NextResponse.json({ error: 'Invitation is no longer valid or its seat reservation was released' }, { status: 409 });
    }
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json({ error: error.message }, { status: (error as { statusCode: number }).statusCode });
    }
    console.error('Error accepting invitation:', error);
    return NextResponse.json({ error: 'Failed to accept invitation' }, { status: 500 });
  }
}
