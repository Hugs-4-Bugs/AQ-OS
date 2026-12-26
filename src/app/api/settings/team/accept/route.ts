import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { acceptInvitation } from '@/lib/invite-lifecycle-service';
import { getInvitationAcceptanceHttpError } from '@/lib/invitation-http-error';

/**
 * POST /api/settings/team/accept
 * Accept a workspace invitation using the shared transactional lifecycle.
 */
export async function POST(request: NextRequest) {
  try {
    const user = await requireAuth(request);
    const body = await request.json();
    const { token } = body;

    if (typeof token !== 'string' || !token.trim()) {
      return NextResponse.json({ error: 'Invitation token is required' }, { status: 400 });
    }

    const invitation = await acceptInvitation(token, user.id, {
      ipAddress: getClientIp(request),
      userAgent: getUserAgent(request),
    });

    const organization = await db.organization.findUnique({
      where: { id: invitation.orgId },
      select: { id: true, name: true, logo: true },
    });

    return NextResponse.json({
      success: true,
      message: 'You have successfully joined the workspace',
      organization: organization ?? {
        id: invitation.orgId,
        name: invitation.orgName,
        logo: null,
      },
      role: invitation.role,
    });
  } catch (error) {
    const mapped = getInvitationAcceptanceHttpError(error);
    if (mapped) {
      return NextResponse.json(
        { error: mapped.message, code: mapped.code },
        { status: mapped.status }
      );
    }

    console.error('Accept workspace invitation error:', error);
    return NextResponse.json({ error: 'Failed to accept invitation' }, { status: 500 });
  }
}
