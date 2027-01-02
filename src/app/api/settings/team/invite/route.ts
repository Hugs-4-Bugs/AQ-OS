// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Settings: Team Invitations API
// GET  /api/settings/team/invite — List pending invitations
// POST /api/settings/team/invite — Invite a team member
//
// W1-D (integrated onto the mega-swarm base):
// - GET is owner/admin-only and NEVER returns stored tokens (the token
//   is a bearer credential that accepts the invite).
// - POST validates the role whitelist (never 'owner' via invite) and
//   email format, verifies membership in the TARGET org (cross-workspace
//   denial when a body orgId is supplied), then delegates to the invite
//   lifecycle service: duplicate checks, seat reservation, hashed-token
//   storage and the invite_created audit event. The raw token is
//   returned ONCE so the inviting admin can deliver the magic link.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import {
  createInvitation,
  sendInviteEmail,
  isValidInviteEmail,
  InvitationError,
  type InviteRole,
} from '@/lib/invite-lifecycle-service';

export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    if (!authUser.orgId) {
      return NextResponse.json({ invitations: [] });
    }

    // Listing invitations is an admin function (mirrors
    // /api/settings/org/invites) — members/viewers get 403.
    const callerMembership = await db.orgMember.findFirst({
      where: { orgId: authUser.orgId, userId: authUser.id, status: 'active' },
    });
    if (!callerMembership || !['owner', 'admin'].includes(callerMembership.role)) {
      return NextResponse.json(
        { error: 'Only workspace owners and admins can view invitations' },
        { status: 403 }
      );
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
        // SECURITY (W1-D): never expose the stored token (hash for new
        // rows, raw for legacy rows) — the raw credential is delivered
        // only once, via the creation response / invite email.
        token: null,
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
    const { email, role, orgId } = body;

    // Email format — validated before any membership/seat mutation.
    if (typeof email !== 'string' || !isValidInviteEmail(email)) {
      return NextResponse.json({ error: 'A valid email address is required' }, { status: 400 });
    }

    // Role whitelist — 'owner' can never be granted through an invitation.
    const validRoles: InviteRole[] = ['admin', 'member', 'viewer'];
    if (typeof role !== 'string' || !validRoles.includes(role as InviteRole)) {
      return NextResponse.json({ error: 'Valid role is required (admin, member, viewer)' }, { status: 400 });
    }

    // Target org: an explicit body orgId is honored ONLY for callers who
    // are already members of that org (cross-workspace denial); otherwise
    // the caller's own org is used.
    const targetOrgId =
      (typeof orgId === 'string' && orgId) || authUser.orgId || '';
    if (!targetOrgId) {
      return NextResponse.json({ error: 'You are not part of an organization' }, { status: 403 });
    }

    // Verify the caller belongs to the target org with an owner/admin role.
    const membership = await db.orgMember.findFirst({
      where: { orgId: targetOrgId, userId: authUser.id, status: 'active' },
    });
    if (!membership) {
      return NextResponse.json(
        { error: 'You are not a member of this organization' },
        { status: 403 }
      );
    }
    if (!['owner', 'admin'].includes(membership.role)) {
      return NextResponse.json(
        { error: 'Only owners and admins can send invitations' },
        { status: 403 }
      );
    }

    // Centralized creation: duplicate checks, seat reservation, hashed
    // token, audit event. The service re-validates everything.
    const invitation = await createInvitation({
      orgId: targetOrgId,
      email: String(email).toLowerCase().trim(),
      role: role as InviteRole,
      invitedBy: authUser.id,
      ipAddress: getClientIp(request),
      userAgent: getUserAgent(request),
    });

    // Send invite email (external delivery). The freshly issued raw
    // token is passed through so no rotation is needed at creation time.
    let emailSent = false;
    try {
      const delivery = await sendInviteEmail(invitation.id, {
        rawToken: invitation.token ?? undefined,
      });
      emailSent = delivery.sent;
    } catch (deliveryError) {
      console.warn('Failed to send invite email:', deliveryError);
      // Continue even if email fails — invitation is still created
    }

    return NextResponse.json(
      {
        invitation: {
          id: invitation.id,
          email: invitation.email,
          role: invitation.role,
          // One-time issuance of the raw token to the creating admin —
          // only the SHA-256 hash is stored server-side.
          token: invitation.token,
          expiresAt: invitation.expiresAt,
          createdAt: invitation.createdAt,
        },
        emailSent,
        message: emailSent
          ? 'Invitation email delivered'
          : 'Invitation created, but email delivery failed',
      },
      { status: 201 }
    );
  } catch (error) {
    // Typed invitation errors carry their HTTP status (409 duplicate,
    // 403 forbidden, 429 seat/pending limits, 400 validation …).
    if (error instanceof InvitationError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
    console.error('Create team invitation error:', error);
    return NextResponse.json(
      { error: 'Failed to create team invitation' },
      { status: 500 }
    );
  }
}
