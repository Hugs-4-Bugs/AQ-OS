import type { Prisma } from '@prisma/client';

type WorkspaceAuthorizationClient = Pick<Prisma.TransactionClient, 'orgMember'>;

/**
 * Revalidate workspace administration inside the transaction that performs
 * the protected mutation. A pre-transaction role check alone is vulnerable
 * to a concurrent role/status change between authorization and write.
 */
export async function assertActiveWorkspaceAdmin(
  client: WorkspaceAuthorizationClient,
  orgId: string,
  userId: string,
): Promise<{ role: string }> {
  const membership = await client.orgMember.findFirst({
    where: { orgId, userId, status: 'active' },
    select: { role: true },
  });

  if (!membership || !['owner', 'admin'].includes(membership.role)) {
    throw new Error('WORKSPACE_ADMIN_REQUIRED');
  }

  return membership;
}
