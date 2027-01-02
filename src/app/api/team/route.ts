// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Team API
// GET: List organization members
// POST: Invite a team member
//
// W1-D (integrated onto the mega-swarm base): creation is delegated to
// the invite lifecycle service — role whitelist (never 'owner' via
// invite), email validation, duplicate + seat checks, hashed-token
// storage and the invite_created audit event. The raw token is issued
// ONCE in the creation response. Listings NEVER include tokens.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth, withPermission } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import {
  createInvitation,
  sendInviteEmail,
  isValidInviteEmail,
  InvitationError,
} from '@/lib/invite-lifecycle-service';
import { getClientIp, getUserAgent } from '@/lib/auth';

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
        invitations: invitations.map((inv) => ({
          id: inv.id,
          email: inv.email,
          role: inv.role,
          // SECURITY (W1-D): the stored token (hash for new rows, raw for
          // legacy rows) is a bearer credential and is never included in
          // member listings.
          token: null,
          createdAt: inv.createdAt,
          expiresAt: inv.expiresAt,
        })),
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
  return withPermission(request, 'team:write', async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of an organization' },
          { status: 400 }
        );
      }

      const body = await request.json();
      const { email, role } = body;

      if (!email || !isValidInviteEmail(String(email))) {
        return NextResponse.json(
          { error: 'Valid email is required' },
          { status: 400 }
        );
      }

      // Role whitelist — 'owner' can never be granted via an invitation.
      const validRoles = ['admin', 'member', 'viewer'];
      if (!role || !validRoles.includes(role)) {
        return NextResponse.json(
          { error: 'Valid role is required (admin, member, viewer)' },
          { status: 400 }
        );
      }

      // Check if user is already a member
      const existingUser = await db.user.findUnique({ where: { email: String(email).toLowerCase().trim() } });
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
          email: String(email).toLowerCase().trim(),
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

      // Centralized creation (W1-D): hashed token storage, seat
      // reservation against the org owner's team_members entitlement,
      // audit event. The raw token is returned ONCE below so the
      // inviting admin can deliver the magic link.
      const invitation = await createInvitation({
        orgId: user.orgId,
        email: String(email).toLowerCase().trim(),
        role,
        invitedBy: user.id,
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      });

      let emailSent = false;
      try {
        const delivery = await sendInviteEmail(invitation.id, {
          rawToken: invitation.token ?? undefined,
        });
        emailSent = delivery.sent;
      } catch (deliveryError) {
        console.warn('Invitation email delivery failed after invitation commit:', deliveryError);
      }

      return NextResponse.json({
        message: emailSent
          ? 'Invitation email delivered'
          : 'Invitation created, but email delivery failed',
        emailSent,
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          // One-time issuance of the raw token — only the SHA-256 hash
          // is stored server-side.
          token: invitation.token,
          createdAt: invitation.createdAt,
          expiresAt: invitation.expiresAt,
        },
      }, { status: 201 });
    } catch (error) {
      // Typed invitation errors carry their HTTP status (409 duplicate,
      // 403 forbidden, 429 seat/pending limits, 400 validation …).
      if (error instanceof InvitationError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can invite members' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
        return NextResponse.json(
          { error: 'Workspace seat limit reached. Upgrade the workspace plan or release an unused seat.', code: 'WORKSPACE_SEAT_LIMIT_REACHED' },
          { status: 409 }
        );
      }
      console.error('Error inviting team member:', error);
      return NextResponse.json(
        { error: 'Failed to send invitation' },
        { status: 500 }
      );
    }
  });
}
