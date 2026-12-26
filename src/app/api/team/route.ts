// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Team API
// GET: List organization members
// POST: Invite a team member
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import crypto from 'crypto';
import { toSafeWorkspaceInvitation } from '@/lib/workspace-invitation-presenter';
import { sendInviteEmail } from '@/lib/invite-lifecycle-service';
import { normalizeInvitationEmail } from '@/lib/invitation-recipient-guard';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';
import { expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';
import { getClientIp, getUserAgent } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/security/audit-chain';

/** GET /api/team — List organization members and pending invitations */
export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of an organization' },
          { status: 400 }
        );
      }

      // The token's orgId is a routing hint, not proof of current membership.
      // Re-check the persisted active membership before exposing workspace data.
      const activeMembership = await db.orgMember.findFirst({
        where: { orgId: user.orgId, userId: user.id, status: 'active' },
        select: { id: true },
      });
      if (!activeMembership) {
        return NextResponse.json({ error: 'Active workspace membership required' }, { status: 403 });
      }

      const [members, invitations] = await Promise.all([
        db.orgMember.findMany({
          where: { orgId: user.orgId },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                avatar: true,
              },
            },
          },
          orderBy: { joinedAt: 'asc' },
        }),
        db.orgInvitation.findMany({
          where: {
            orgId: user.orgId,
            acceptedAt: null,
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);

      return NextResponse.json({
        members: members.map((m) => ({
          id: m.id,
          userId: m.userId,
          role: m.role,
          status: m.status,
          joinedAt: m.joinedAt,
          user: m.user,
        })),
        invitations: invitations.map(toSafeWorkspaceInvitation),
      });
    } catch (error) {
      console.error('Error fetching team:', error);
      return NextResponse.json(
        { error: 'Failed to fetch team members' },
        { status: 500 }
      );
    }
  });
}

/** POST /api/team — Invite a team member */
export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of an organization' },
          { status: 400 }
        );
      }

      const actorMembership = await db.orgMember.findFirst({
        where: { orgId: user.orgId, userId: user.id, status: 'active' },
        select: { role: true },
      });
      if (!actorMembership || !['owner', 'admin'].includes(actorMembership.role)) {
        return NextResponse.json({ error: 'Only active workspace owners and admins can invite members' }, { status: 403 });
      }

      const body = await request.json();
      const { email, role } = body;
      if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        return NextResponse.json({ error: 'Valid email is required' }, { status: 400 });
      }
      const normalizedEmail = normalizeInvitationEmail(email);

      if (!email || !email.includes('@')) {
        return NextResponse.json(
          { error: 'Valid email is required' },
          { status: 400 }
        );
      }

      const validRoles = ['admin', 'member', 'viewer'];
      if (!role || !validRoles.includes(role)) {
        return NextResponse.json(
          { error: 'Valid role is required (admin, member, viewer)' },
          { status: 400 }
        );
      }

      // Check if user is already a member
      const existingUser = await db.user.findUnique({ where: { email: normalizedEmail } });
      if (existingUser) {
        const existingMember = await db.orgMember.findFirst({
          where: { orgId: user.orgId, userId: existingUser.id, status: { in: ['active', 'suspended'] } },
        });
        if (existingMember) {
          return NextResponse.json(
            { error: 'This user is already a team member' },
            { status: 409 }
          );
        }
      }

      // Check for existing pending invitation
      const existingInvitation = await db.orgInvitation.findFirst({
        where: {
          orgId: user.orgId,
          email: normalizedEmail,
          acceptedAt: null,
          expiresAt: { gt: new Date() },
        },
      });
      if (existingInvitation) {
        return NextResponse.json(
          { error: 'An invitation has already been sent to this email' },
          { status: 409 }
        );
      }

      // Create invitation with token
      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

      // Reserve a seat atomically before creating the invitation. The
      // reservation and invitation write share one transaction, so a failed
      // invitation insert cannot leak capacity.
      const invitation = await db.$transaction(async (tx) => {
        // Revalidate authorization in the same transaction as seat reservation
        // and invitation creation to close the pre-check/write race.
        await assertActiveWorkspaceAdmin(tx, user.orgId!, user.id);

        const organization = await tx.organization.findUnique({
          where: { id: user.orgId! },
          select: { id: true, seatLimit: true },
        });
        if (!organization) throw new Error('WORKSPACE_NOT_FOUND');

        const existingMembers = await tx.orgMember.findMany({
          where: { orgId: organization.id, status: { in: ['active', 'suspended'] } },
          select: { user: { select: { email: true } } },
        });
        if (existingMembers.some((member) => normalizeInvitationEmail(member.user.email) === normalizedEmail)) {
          throw new Error('MEMBER_ALREADY_EXISTS');
        }

        const pendingCount = await tx.orgInvitation.count({
          where: { orgId: organization.id, acceptedAt: null, expiresAt: { gt: new Date() } },
        });
        if (pendingCount >= 50) throw new Error('INVITATION_LIMIT_REACHED');

        const pendingInvitations = await tx.orgInvitation.findMany({
          where: { orgId: organization.id, acceptedAt: null, expiresAt: { gt: new Date() } },
          select: { email: true },
        });
        if (pendingInvitations.some((invite) => normalizeInvitationEmail(invite.email) === normalizedEmail)) {
          throw new Error('INVITATION_ALREADY_EXISTS');
        }

        // Release expired, still-pending invitations before checking capacity.
        // Conditional updates ensure a reservation can be released only once.
        const expiredInvitations = await tx.orgInvitation.findMany({
          where: {
            orgId: organization.id,
            acceptedAt: null,
            expiresAt: { lte: new Date() },
            seatReserved: true,
          },
          select: { id: true },
        });
        for (const expired of expiredInvitations) {
          await expireWorkspaceInvitationIfDue(tx, expired.id, organization.id);
        }

        await reserveWorkspaceSeat(tx, organization.id, organization.seatLimit);

        const createdInvitation = await tx.orgInvitation.create({
          data: {
            orgId: user.orgId!,
            email: email.toLowerCase().trim(),
            role,
            token,
            invitedBy: user.id,
            expiresAt,
            seatReserved: true,
          },
        });

        await recordAuditEvent({
          actorId: user.id,
          action: 'workspace_invitation_created',
          resource: 'org_invitation',
          resourceId: createdInvitation.id,
          details: {
            orgId: user.orgId,
            invitationId: createdInvitation.id,
            email: createdInvitation.email,
            role: createdInvitation.role,
          },
          ipAddress: getClientIp(request),
          userAgent: getUserAgent(request),
        }, tx);

        return createdInvitation;
      });

      let emailSent = false;
      try {
        const delivery = await sendInviteEmail(invitation.id);
        emailSent = delivery.sent;
      } catch (deliveryError) {
        console.error('Invitation email delivery failed after invitation commit:', deliveryError);
      }
      return NextResponse.json({
        message: emailSent ? 'Invitation email delivered' : 'Invitation created, but email delivery failed',
        emailSent,
        invitation: toSafeWorkspaceInvitation(invitation),
      }, { status: 201 });
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can invite members' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
        return NextResponse.json(
          { error: 'Workspace seat limit reached. Upgrade the workspace plan or release an unused seat.', code: 'WORKSPACE_SEAT_LIMIT_REACHED' },
          { status: 409 }
        );
      }
      if (error instanceof Error && error.message === 'MEMBER_ALREADY_EXISTS') {
        return NextResponse.json({ error: 'This user is already a team member' }, { status: 409 });
      }
      if (error instanceof Error && error.message === 'INVITATION_LIMIT_REACHED') {
        return NextResponse.json({ error: 'Maximum pending invitations reached', code: 'INVITATION_LIMIT_REACHED' }, { status: 409 });
      }
      if (error instanceof Error && error.message === 'INVITATION_ALREADY_EXISTS') {
        return NextResponse.json({ error: 'An active invitation already exists for this email' }, { status: 409 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND') {
        return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
      }
      console.error('Error inviting team member:', error);
      return NextResponse.json(
        { error: 'Failed to send invitation' },
        { status: 500 }
      );
    }
  });
}
