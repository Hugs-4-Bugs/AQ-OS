// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Workspace Ownership Transfer API
// POST /api/team/transfer-ownership
//
// The ONLY sanctioned path that changes the workspace owner. Only the
// current ACTIVE OWNER may transfer ownership to another ACTIVE member of
// the same workspace. The transfer, the membership role swap, the
// Organization.ownerId update and the HIGH-severity audit event all run
// inside ONE transaction (transactional audit logging — fail closed).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { transferWorkspaceOwnership } from '@/lib/workspace-ownership-transfer-service';
import { getClientIp, getUserAgent } from '@/lib/auth';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      if (!user.orgId) {
        return NextResponse.json(
          { error: 'You are not part of an organization' },
          { status: 400 },
        );
      }

      const body = await request.json().catch(() => ({}));
      const membershipId = typeof body.membershipId === 'string' ? body.membershipId : undefined;
      if (!membershipId) {
        return NextResponse.json(
          { error: 'A target membershipId is required' },
          { status: 400 },
        );
      }

      const result = await db.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: user.orgId!,
          actorUserId: user.id,
          targetMembershipId: membershipId,
          ipAddress: getClientIp(request),
          userAgent: getUserAgent(request),
        }),
      );

      return NextResponse.json({
        message: 'Workspace ownership transferred successfully',
        transfer: result,
      });
    } catch (error) {
      if (error instanceof Error) {
        const message = error.message;
        if (message === 'WORKSPACE_OWNER_REQUIRED') {
          return NextResponse.json(
            { error: 'Only the active workspace owner can transfer ownership' },
            { status: 403 },
          );
        }
        if (message === 'TEAM_MEMBER_NOT_FOUND') {
          return NextResponse.json({ error: 'Team member not found' }, { status: 404 });
        }
        if (message === 'WORKSPACE_TRANSFER_TO_SELF_FORBIDDEN') {
          return NextResponse.json(
            { error: 'Cannot transfer ownership to yourself' },
            { status: 400 },
          );
        }
        if (message === 'WORKSPACE_TRANSFER_TARGET_IS_OWNER') {
          return NextResponse.json(
            { error: 'Target member is already the owner' },
            { status: 400 },
          );
        }
        if (message === 'WORKSPACE_TRANSFER_TARGET_INACTIVE') {
          return NextResponse.json(
            { error: 'Target member must be active to receive ownership' },
            { status: 409 },
          );
        }
        if (message === 'WORKSPACE_MEMBERSHIP_STATE_CHANGED') {
          return NextResponse.json(
            { error: 'Workspace membership changed concurrently; reload and retry' },
            { status: 409 },
          );
        }
        if (message === 'WORKSPACE_OWNER_INVARIANT_VIOLATED') {
          return NextResponse.json(
            { error: 'Ownership invariant violated; transfer aborted and rolled back' },
            { status: 409 },
          );
        }
      }
      console.error('Error transferring workspace ownership:', error);
      return NextResponse.json(
        { error: 'Failed to transfer workspace ownership' },
        { status: 500 },
      );
    }
  });
}
