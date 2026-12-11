import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { createInvitation, listOrgInvitations, sendInviteEmail, type InviteRole } from '@/lib/invite-lifecycle-service';
import { toSafeWorkspaceInvitation } from '@/lib/workspace-invitation-presenter';

// ═══════════════════════════════════════════════════════════════════
// GET /api/settings/org/invites — List all org invitations
// POST /api/settings/org/invites — Create new invitation
// ═══════════════════════════════════════════════════════════════════

export async function GET(request: NextRequest) {
  try {
    const authUser = await getAuthUser(request);
    if (!authUser) {
      return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    }

    if (!authUser.orgId) {
      return NextResponse.json({ error: 'No organization found' }, { status: 404 });
    }

    // SECURITY HARDENING: listing invitations is an admin function.
    // Require owner/admin membership (mirrors POST + settings/team/invite).
    const membership = await db.orgMember.findFirst({
      where: { orgId: authUser.orgId, userId: authUser.id, status: 'active' },
    });
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      return NextResponse.json(
        { error: 'Only owners and admins can view invitations' },
        { status: 403 }
      );
    }

    const invitations = await listOrgInvitations(authUser.orgId);

    return NextResponse.json({ invitations: invitations.map(({ token: _token, ...safe }) => safe) });
  } catch (error) {
    console.error('List org invitations error:', error);
    return NextResponse.json(
      { error: 'Failed to fetch invitations' },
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
      return NextResponse.json({ error: 'No organization found' }, { status: 404 });
    }

    // SECURITY HARDENING (privilege-escalation fix): this route previously
    // had NO role gate — any member/viewer could invite themselves as an
    // org admin. Enforce owner/admin membership (same as the parallel
    // route at /api/settings/team/invite).
    const membership = await db.orgMember.findFirst({
      where: { orgId: authUser.orgId, userId: authUser.id, status: 'active' },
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

    const body = await request.json();
    const { email, role } = body;

    if (!email) {
      return NextResponse.json(
        { error: 'Email is required' },
        { status: 400 }
      );
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { error: 'Invalid email format' },
        { status: 400 }
      );
    }

    // Validate role
    const validRoles: InviteRole[] = ['admin', 'member', 'viewer'];
    if (!role || !validRoles.includes(role)) {
      return NextResponse.json(
        { error: `Invalid role. Must be one of: ${validRoles.join(', ')}` },
        { status: 400 }
      );
    }

    // Create invitation
    const invitation = await createInvitation({
      orgId: authUser.orgId,
      email,
      role,
      invitedBy: authUser.id,
    });

    await logAuthEvent({
      userId: authUser.id,
      action: 'workspace_invitation_created',
      details: JSON.stringify({ orgId: authUser.orgId, invitationId: invitation.id, email: invitation.email, role: invitation.role }),
      ipAddress: getClientIp(request),
      userAgent: getUserAgent(request),
      resource: 'org_invitation',
      resourceId: invitation.id,
    });

    // Send invite email
    try {
      await sendInviteEmail(invitation.id);
    } catch (emailError) {
      console.warn('Failed to send invite email:', emailError);
      // Continue even if email fails — invitation is still created
    }

    return NextResponse.json({ invitation: toSafeWorkspaceInvitation(invitation) }, { status: 201 });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can send invitations' }, { status: 403 });
      }
      if (error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
        return NextResponse.json({ error: 'Workspace seat limit reached', code: 'WORKSPACE_SEAT_LIMIT_REACHED' }, { status: 409 });
      }
      if (error.message.includes('already') || error.message.includes('Invalid') || error.message.includes('Maximum') || error.message.includes('Only organization')) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }
    console.error('Create invitation error:', error);
    return NextResponse.json(
      { error: 'Failed to create invitation' },
      { status: 500 }
    );
  }
}
