// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Team Member API
// PATCH: Update team member role
// DELETE: Remove team member
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';
import { logAuthEvent, getClientIp, getUserAgent } from '@/lib/auth';

/** PATCH /api/team/[id] — Update a member role or lifecycle status */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;
      if (!user.orgId) {
        return NextResponse.json({ error: 'You are not part of an organization' }, { status: 400 });
      }

      const actorMembership = await db.orgMember.findFirst({
        where: { orgId: user.orgId, userId: user.id, status: 'active' },
        select: { role: true },
      });
      if (!actorMembership || !['owner', 'admin'].includes(actorMembership.role)) {
        return NextResponse.json({ error: 'Only active workspace owners and admins can manage members' }, { status: 403 });
      }

      const member = await db.orgMember.findFirst({ where: { id, orgId: user.orgId } });
      if (!member) {
        return NextResponse.json({ error: 'Team member not found' }, { status: 404 });
      }
      if (member.role === 'owner') {
        return NextResponse.json({ error: 'Cannot change the owner membership' }, { status: 403 });
      }
      if (member.userId === user.id) {
        return NextResponse.json({ error: 'Cannot change your own membership' }, { status: 403 });
      }

      const body = await request.json();
      const role = body.role as string | undefined;
      const status = body.status as string | undefined;
      const validRoles = ['admin', 'member', 'viewer'];
      const validStatuses = ['active', 'suspended', 'deactivated'];

      if (role !== undefined && !validRoles.includes(role)) {
        return NextResponse.json({ error: 'Valid role is required (admin, member, viewer)' }, { status: 400 });
      }
      if (status !== undefined && !validStatuses.includes(status)) {
        return NextResponse.json({ error: 'Valid status is required (active, suspended, deactivated)' }, { status: 400 });
      }
      if (role === undefined && status === undefined) {
        return NextResponse.json({ error: 'Provide a role or membership status to update' }, { status: 400 });
      }

      const updated = await db.$transaction(async (tx) => {
        await assertActiveWorkspaceAdmin(tx, user.orgId!, user.id);
        const current = await tx.orgMember.findFirst({ where: { id, orgId: user.orgId! } });
        if (!current) throw new Error('TEAM_MEMBER_NOT_FOUND');
        if (current.role === 'owner') throw new Error('WORKSPACE_OWNER_PROTECTED');
        if (current.userId === user.id) throw new Error('WORKSPACE_SELF_MANAGEMENT_FORBIDDEN');

        if (status === 'active' && current.status !== 'active') {
          const otherActiveMembership = await tx.orgMember.findFirst({
            where: { userId: current.userId, status: 'active', NOT: { id: current.id } },
            select: { id: true },
          });
          if (otherActiveMembership) throw new Error('USER_ALREADY_IN_ANOTHER_WORKSPACE');

          const organization = await tx.organization.findUnique({
            where: { id: user.orgId! },
            select: { seatLimit: true },
          });
          if (!organization) throw new Error('WORKSPACE_NOT_FOUND');

          await reserveWorkspaceSeat(tx, user.orgId!, organization.seatLimit);
        } else if (status !== undefined && status !== 'active' && current.status === 'active') {
          await tx.organization.updateMany({
            where: { id: user.orgId!, seatsReserved: { gt: 0 } },
            data: { seatsReserved: { decrement: 1 } },
          });
        }

        const data: { role?: string; status?: string } = {};
        if (role !== undefined) data.role = role;
        if (status !== undefined) data.status = status;
        const result = await tx.orgMember.update({
          where: { id },
          data,
          include: { user: { select: { id: true, name: true, email: true, avatar: true } } },
        });

        if (status === 'active') {
          const workspaceClaim = await tx.user.updateMany({
            where: { id: current.userId, OR: [{ orgId: null }, { orgId: user.orgId }] },
            data: { orgId: user.orgId },
          });
          if (workspaceClaim.count !== 1) throw new Error('USER_ALREADY_IN_ANOTHER_WORKSPACE');
        } else if (status !== undefined && status !== 'active') {
          await tx.user.updateMany({ where: { id: current.userId, orgId: user.orgId }, data: { orgId: null } });
        }
        return result;
      });

      await logAuthEvent({
        userId: user.id,
        action: 'workspace_member_updated',
        details: JSON.stringify({ orgId: user.orgId, membershipId: updated.id, targetUserId: updated.userId, role: updated.role, status: updated.status }),
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
        resource: 'org_member',
        resourceId: updated.id,
      });

      return NextResponse.json({
        message: 'Workspace membership updated successfully',
        member: {
          id: updated.id,
          userId: updated.userId,
          role: updated.role,
          status: updated.status,
          joinedAt: updated.joinedAt,
          user: updated.user,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can manage members' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_OWNER_PROTECTED') {
        return NextResponse.json({ error: 'Cannot change or remove the organization owner' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_SELF_MANAGEMENT_FORBIDDEN') {
        return NextResponse.json({ error: 'Cannot change or remove your own membership' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'TEAM_MEMBER_NOT_FOUND') {
        return NextResponse.json({ error: 'Team member not found' }, { status: 404 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_SEAT_LIMIT_REACHED') {
        return NextResponse.json({ error: 'Workspace seat limit reached', code: 'WORKSPACE_SEAT_LIMIT_REACHED' }, { status: 409 });
      }
      if (error instanceof Error && error.message === 'USER_ALREADY_IN_ANOTHER_WORKSPACE') {
        return NextResponse.json({ error: 'User already has an active workspace membership' }, { status: 409 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_NOT_FOUND') {
        return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
      }
      console.error('Error updating team membership:', error);
      return NextResponse.json({ error: 'Failed to update team membership' }, { status: 500 });
    }
  });
}

/** DELETE /api/team/[id] — Remove team member */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { id } = await params;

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
        return NextResponse.json({ error: 'Only active workspace owners and admins can manage members' }, { status: 403 });
      }

      // Find the member
      const member = await db.orgMember.findFirst({
        where: { id, orgId: user.orgId },
      });

      if (!member) {
        return NextResponse.json(
          { error: 'Team member not found' },
          { status: 404 }
        );
      }

      // Cannot remove owner
      if (member.role === 'owner') {
        return NextResponse.json(
          { error: 'Cannot remove the organization owner' },
          { status: 403 }
        );
      }

      // Cannot remove yourself
      if (member.userId === user.id) {
        return NextResponse.json(
          { error: 'Cannot remove yourself' },
          { status: 403 }
        );
      }

      // Soft-deactivate the membership so its audit/history remains intact.
      // Release exactly one occupied seat only when the row was active.
      const changed = await db.$transaction(async (tx) => {
        await assertActiveWorkspaceAdmin(tx, user.orgId!, user.id);
        const current = await tx.orgMember.findFirst({ where: { id, orgId: user.orgId! } });
        if (!current) throw new Error('TEAM_MEMBER_NOT_FOUND');
        if (current.role === 'owner') throw new Error('WORKSPACE_OWNER_PROTECTED');
        if (current.userId === user.id) throw new Error('WORKSPACE_SELF_MANAGEMENT_FORBIDDEN');

        const deactivated = await tx.orgMember.updateMany({
          where: { id, orgId: user.orgId!, status: 'active', role: { not: 'owner' } },
          data: { status: 'deactivated' },
        });
        if (deactivated.count !== 1) return false;

        await tx.organization.updateMany({
          where: { id: user.orgId!, seatsReserved: { gt: 0 } },
          data: { seatsReserved: { decrement: 1 } },
        });
        await tx.user.updateMany({
          where: { id: member.userId, orgId: user.orgId },
          data: { orgId: null },
        });
        return true;
      });

      if (!changed) {
        return NextResponse.json({ error: 'Team membership is no longer active' }, { status: 409 });
      }

      await logAuthEvent({
        userId: user.id,
        action: 'workspace_member_deactivated',
        details: JSON.stringify({ orgId: user.orgId, membershipId: id, targetUserId: member.userId }),
        ipAddress: getClientIp(request),
        userAgent: getUserAgent(request),
        resource: 'org_member',
        resourceId: id,
      });

      return NextResponse.json({
        message: 'Team member deactivated and workspace seat released',
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'WORKSPACE_ADMIN_REQUIRED') {
        return NextResponse.json({ error: 'Only active workspace owners and admins can manage members' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_OWNER_PROTECTED') {
        return NextResponse.json({ error: 'Cannot change or remove the organization owner' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'WORKSPACE_SELF_MANAGEMENT_FORBIDDEN') {
        return NextResponse.json({ error: 'Cannot change or remove your own membership' }, { status: 403 });
      }
      if (error instanceof Error && error.message === 'TEAM_MEMBER_NOT_FOUND') {
        return NextResponse.json({ error: 'Team member not found' }, { status: 404 });
      }
      console.error('Error removing team member:', error);
      return NextResponse.json(
        { error: 'Failed to remove team member' },
        { status: 500 }
      );
    }
  });
}
