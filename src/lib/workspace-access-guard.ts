import type { Prisma } from '@prisma/client';

type WorkspaceAuthorizationClient = Pick<Prisma.TransactionClient, 'orgMember'>;

/** Require a persisted active membership before exposing workspace data. */
export async function assertActiveWorkspaceMember(client: WorkspaceAuthorizationClient, orgId: string, userId: string): Promise<{ role: string }> {
  const membership = await client.orgMember.findFirst({ where: { orgId, userId, status: 'active' }, select: { role: true } });
  if (!membership) throw new Error('WORKSPACE_MEMBER_REQUIRED');
  return { role: membership.role };
}

/**
 * Revalidate and lock the persisted owner/admin membership inside the same
 * transaction as the protected mutation. The conditional no-op update obtains
 * a write lock: a concurrent demotion either commits first and makes this
 * update match zero rows, or waits until the authorized mutation commits.
 */
export async function assertActiveWorkspaceAdmin(
  client: WorkspaceAuthorizationClient,
  orgId: string,
  userId: string,
): Promise<{ role: string }> {
  const membership = await client.orgMember.findFirst({
    where: { orgId, userId, status: 'active' },
    select: { id: true, role: true },
  });

  if (!membership || !['owner', 'admin'].includes(membership.role)) {
    throw new Error('WORKSPACE_ADMIN_REQUIRED');
  }

  // This conditional no-op write serializes authorization with concurrent
  // role/status changes on databases that honor row-level write locks.
  const locked = await client.orgMember.updateMany({
    where: {
      id: membership.id,
      orgId,
      userId,
      status: 'active',
      role: { in: ['owner', 'admin'] },
    },
    data: { role: membership.role },
  });
  if (locked.count !== 1) {
    throw new Error('WORKSPACE_ADMIN_REQUIRED');
  }

  return { role: membership.role };
}


/**
 * Protect the immutable workspace-owner invariant and prevent self-management.
 * Call this again against the target membership read inside the mutation tx.
 */
export function assertWorkspaceMemberCanBeManaged(
  member: { role: string; userId: string },
  actorUserId: string,
): void {
  if (member.role === 'owner') {
    throw new Error('WORKSPACE_OWNER_PROTECTED');
  }
  if (member.userId === actorUserId) {
    throw new Error('WORKSPACE_SELF_MANAGEMENT_FORBIDDEN');
  }
}
