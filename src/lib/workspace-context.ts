import { db } from '@/lib/db';

/**
 * Resolve workspace scope only from a persisted active membership that agrees
 * with the user's current org pointer. A historical User.orgId value alone
 * must never grant workspace access to suspended or removed members.
 */
export async function getActiveWorkspaceIdForUser(userId: string): Promise<string | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { orgId: true, isActive: true },
  });

  if (!user?.isActive || !user.orgId) return null;

  const membership = await db.orgMember.findFirst({
    where: {
      userId,
      orgId: user.orgId,
      status: 'active',
    },
    select: { orgId: true },
  });

  return membership?.orgId ?? null;
}
