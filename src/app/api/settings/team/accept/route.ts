// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Settings: Team Accept Invitation API Route
// POST /api/settings/team/accept — Accept team invitation
//
// W1-D (integrated onto the mega-swarm base): acceptance logic is
// centralized in the invite lifecycle service — token hash lookup
// (legacy raw fallback), expiry, EMAIL MATCH with the accepting
// account, seat limit, and an ATOMIC claim (conditional updateMany)
// so two parallel accepts of the same token produce exactly one
// membership. Typed InvitationErrors map onto their HTTP statuses.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, getClientIp, getUserAgent } from '@/lib/auth';
import { acceptInvitation, InvitationError } from '@/lib/invite-lifecycle-service';
import { getInvitationAcceptanceHttpError } from '@/lib/invitation-http-error';

// POST /api/settings/team/accept - Accept team invitation
export async function POST(request: NextRequest) {
  try {
    const user = await requireAuth(request);
    const ip = getClientIp(request);
    const ua = getUserAgent(request);

    const body = await request.json();
    const { token } = body;

    if (typeof token !== 'string' || !token.trim()) {
      return NextResponse.json({ error: 'Invitation token is required' }, { status: 400 });
    }

    const result = await acceptInvitation(token, user.id, {
      ipAddress: ip,
      userAgent: ua,
    });

    return NextResponse.json({
      success: true,
      message: 'You have successfully joined the workspace',
      organization: result.organization,
      role: result.role,
    });
  } catch (error) {
    // Typed invitation errors carry their HTTP status (403 email
    // mismatch, 409 duplicate, 410 expired, 429 seat limit, 404 token).
    if (error instanceof InvitationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    // Legacy message-based mapping for errors raised outside the typed
    // invitation contract.
    const mapped = getInvitationAcceptanceHttpError(error);
    if (mapped) {
      return NextResponse.json(
        { error: mapped.message },
        { status: mapped.status }
      );
    }
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json(
        { error: error.message },
        { status: (error as { statusCode: number }).statusCode }
      );
    }
    console.error('Accept workspace invitation error:', error);
    return NextResponse.json({ error: 'Failed to accept invitation' }, { status: 500 });
  }
}
