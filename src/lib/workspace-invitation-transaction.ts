import type { Prisma } from '@prisma/client';

type WorkspaceInvitationTransactionClient = Pick<Prisma.TransactionClient, 'orgInvitation' | 'organization'>;
const EXPIRED_INVITATION_SENTINEL = new Date(0);

/**
 * Delete only a pending invitation, release its reservation exactly once,
 * and serialize the operation against concurrent acceptance.
 * The epoch acceptedAt value is the legacy expired-state sentinel.
 */
export async function deletePendingWorkspaceInvitation(
  client: WorkspaceInvitationTransactionClient,
  invitationId: string,
  orgId: string,
): Promise<void> {
  const pendingWhere = {
    id: invitationId,
    orgId,
    OR: [{ acceptedAt: null }, { acceptedAt: EXPIRED_INVITATION_SENTINEL }],
  };

  const released = await client.orgInvitation.updateMany({
    where: { ...pendingWhere, seatReserved: true },
    data: { seatReserved: false },
  });

  if (released.count === 1) {
    const decremented = await client.organization.updateMany({
      where: { id: orgId, seatsReserved: { gt: 0 } },
      data: { seatsReserved: { decrement: 1 } },
    });
    if (decremented.count !== 1) throw new Error('WORKSPACE_SEAT_COUNTER_INVARIANT_BROKEN');
  }

  const deleted = await client.orgInvitation.deleteMany({ where: pendingWhere });
  if (deleted.count !== 1) throw new Error('INVITATION_NOT_PENDING');
}

/** Update only a pending, unexpired invitation that still holds its seat. */
export async function updatePendingWorkspaceInvitationRole(
  client: WorkspaceInvitationTransactionClient,
  invitationId: string,
  orgId: string,
  role: string,
) {
  const updated = await client.orgInvitation.updateMany({
    where: { id: invitationId, orgId, acceptedAt: null, expiresAt: { gt: new Date() }, seatReserved: true },
    data: { role },
  });
  if (updated.count !== 1) throw new Error('INVITATION_NOT_PENDING');
  return client.orgInvitation.findUniqueOrThrow({ where: { id: invitationId } });
}
