// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Team Invitation API
// GET: Get invitation details (public, no auth required — the token IS
//      the credential; this path is exempted from auth in src/proxy.ts)
// POST: Accept invitation (requires auth)
//
// W1-D (integrated onto the mega-swarm base): token lookups are
// hash-aware (SHA-256 hashed storage with legacy raw-token fallback);
// the route pre-checks link state and account isolation BEFORE
// invoking the service's ATOMIC claim — two parallel accepts of the
// same token produce exactly one membership. The accepting account's
// email must match the invited email.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { withAuth } from '@/lib/auth-middleware';
import { getClientIp, getUserAgent } from '@/lib/auth';
import { db } from '@/lib/db';
import { acceptInvitation } from '@/lib/invite-lifecycle-service';
import { expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';
import { getInvitationAcceptanceHttpError } from '@/lib/invitation-http-error';

/**
 * Token-hash-aware lookup (W1-D): new invitations store only a
 * SHA-256 hash of the bearer token; legacy rows still hold the raw
 * token. Mirrors the service's findInvitationByToken, resolving
 * directly against the invitation table so this route stays
 * self-contained.
 */
async function resolveInvitationByToken(rawToken: string) {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  const hashed = crypto.createHash('sha256').update(trimmed).digest('hex');
  const byHash = await db.orgInvitation.findUnique({ where: { token: hashed } });
  if (byHash) return byHash;
  // Legacy pre-hash row (7-day TTL caps exposure).
  return db.orgInvitation.findUnique({ where: { token: trimmed } });
}

/** GET /api/team/invite/[token] — Get invitation details (public) */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params;

    const invitation = await resolveInvitationByToken(token);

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
      try {
        await db.$transaction((tx) =>
          expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId)
        );
      } catch {
        // Best-effort expired-seat release — the 410 response is
        // authoritative.
      }
      return NextResponse.json(
        { error: 'Invitation has expired', expired: true },
        { status: 410 }
      );
    }

    // Preserve the historical response shape: the invitee's accept page
    // shows which org invited them and by whom. The stored token is a
    // (hashed) bearer credential and is NEVER included.
    const [organization, inviter] = await Promise.all([
      db.organization.findUnique({
        where: { id: invitation.orgId },
        select: { id: true, name: true, logo: true },
      }),
      db.user.findUnique({
        where: { id: invitation.invitedBy },
        select: { name: true, email: true },
      }),
    ]);

    return NextResponse.json({
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        organization: organization ?? undefined,
        inviter: inviter ?? undefined,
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

      const invitation = await resolveInvitationByToken(token);

      if (!invitation) {
        return NextResponse.json(
          { error: 'Invitation not found' },
          { status: 404 }
        );
      }

      // Epoch sentinel = released expiry (legacy expired state)
      if (invitation.acceptedAt?.getTime() === 0) {
        return NextResponse.json({ error: 'Invitation has expired' }, { status: 410 });
      }
      if (invitation.acceptedAt) {
        return NextResponse.json(
          { error: 'Invitation has already been accepted', alreadyAccepted: true },
          { status: 410 }
        );
      }

      if (invitation.expiresAt <= new Date()) {
        try {
          await db.$transaction((tx) =>
            expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId)
          );
        } catch {
          // Best-effort expired-seat release — the 410 response is
          // authoritative.
        }
        return NextResponse.json(
          { error: 'Invitation has expired', expired: true },
          { status: 410 }
        );
      }

      // ACCOUNT ISOLATION: the accepting user's email must MATCH the
      // invited email. Without this check, any authenticated user holding
      // the token (leaked, brute-forced or resent by a compromised route)
      // could join an organization they were never invited to.
      const normalizedUserEmail = String(user.email || '').toLowerCase().trim();
      const normalizedInviteEmail = String(invitation.email || '').toLowerCase().trim();
      if (normalizedUserEmail !== normalizedInviteEmail) {
        return NextResponse.json(
          { error: 'This invitation was issued to a different email address' },
          { status: 403 }
        );
      }

      // Use the shared acceptance service so all invitation entry points
      // enforce the same email, seat-reservation, replay and membership rules.
      const result = await acceptInvitation(token, user.id, {
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
      });

      return NextResponse.json({
        message: 'Invitation accepted successfully',
        orgId: result.organization.id,
        role: result.role,
      });
    } catch (error) {
      const mappedError = getInvitationAcceptanceHttpError(error);
      if (mappedError) {
        return NextResponse.json({ error: mappedError.message }, { status: mappedError.status });
      }
      // The lifecycle service reports seat exhaustion with a typed
      // error whose message starts with 'Team seat limit reached'.
      if (error instanceof Error && error.message.includes('seat limit')) {
        return NextResponse.json(
          { error: 'Team seat limit reached. The organization owner must upgrade the plan or revoke other invitations before accepting.' },
          { status: 429 }
        );
      }
      console.error('Error accepting invitation:', error);
      return NextResponse.json(
        { error: 'Failed to accept invitation' },
        { status: 500 }
      );
    }
  });
}
