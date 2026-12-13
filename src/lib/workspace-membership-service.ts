import type { Prisma } from '@prisma/client';
import { assertWorkspaceMemberCanBeManaged } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat, releaseWorkspaceSeat } from '@/lib/workspace-seat-service';

type WorkspaceMembershipClient = Pick<
  Prisma.TransactionClient,
  'orgMember' | 'organization' | 'user'
>;

export interface WorkspaceMembershipUpdate {
  role?: string;
  status?: 'active' | 'suspended' | 'deactivated';
}

/**
 * Apply a membership state change and its seat/user-account side effects
 * using one conditional state claim. This prevents two concurrent requests
 * from both releasing or reserving a seat for the same transition.
 *
 * The caller must run this helper inside the same transaction as its
 * owner/admin authorization check.
 */
export async function updateWorkspaceMembership(
  client: WorkspaceMembershipClient,
  orgId: string,
  membershipId: string,
  actorUserId: string,
  updates: WorkspaceMembershipUpdate,
) {
  const current = await client.orgMember.findFirst({
    where: { id: membershipId, orgId },
  });
  if (!current) throw new Error('TEAM_MEMBER_NOT_FOUND');
  assertWorkspaceMemberCanBeManaged(current, actorUserId);

  if (updates.status === 'active' && current.status !== 'active') {
    const otherActiveMembership = await client.orgMember.findFirst({
      where: { userId: current.userId, status: 'active', NOT: { id: current.id } },
      select: { id: true },
    });
    if (otherActiveMembership) throw new Error('USER_ALREADY_IN_ANOTHER_WORKSPACE');

    const organization = await client.organization.findUnique({
      where: { id: orgId },
      select: { seatLimit: true },
    });
    if (!organization) throw new Error('WORKSPACE_NOT_FOUND');

    // Reserve first. If the conditional state claim below loses a race, the
    // caller's transaction rolls this reservation back.
    await reserveWorkspaceSeat(client, orgId, organization.seatLimit);
  }

  const data: { role?: string; status?: string } = {};
  if (updates.role !== undefined) data.role = updates.role;
  if (updates.status !== undefined) data.status = updates.status;

  // This conditional write is the single-winner claim for a transition.
  // Including the prior role as well as status prevents concurrent role/status
  // updates from silently overwriting one another.
  const claimed = await client.orgMember.updateMany({
    where: {
      id: membershipId,
      orgId,
      status: current.status,
      role: current.role,
    },
    data,
  });
  if (claimed.count !== 1) throw new Error('WORKSPACE_MEMBERSHIP_STATE_CHANGED');

  if (
    updates.status !== undefined &&
    updates.status !== 'active' &&
    current.status === 'active'
  ) {
    await releaseWorkspaceSeat(client, orgId);
  }

  if (updates.status === 'active') {
    const workspaceClaim = await client.user.updateMany({
      where: {
        id: current.userId,
        OR: [{ orgId: null }, { orgId }],
      },
      data: { orgId },
    });
    if (workspaceClaim.count !== 1) throw new Error('USER_ALREADY_IN_ANOTHER_WORKSPACE');
  } else if (updates.status !== undefined) {
    await client.user.updateMany({
      where: { id: current.userId, orgId },
      data: { orgId: null },
    });
  }

  const updated = await client.orgMember.findFirst({
    where: { id: membershipId, orgId },
    include: {
      user: { select: { id: true, name: true, email: true, avatar: true } },
    },
  });
  if (!updated) throw new Error('TEAM_MEMBER_NOT_FOUND');
  return updated;
}
