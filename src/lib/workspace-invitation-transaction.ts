import type { Prisma } from '@prisma/client';
import { releaseWorkspaceSeat } from '@/lib/workspace-seat-service';

type WorkspaceInvitationTransactionClient = Pick<Prisma.TransactionClient, 'orgInvitation' | 'organization'>;
const EXPIRED_INVITATION_SENTINEL = new Date(0);

/**
 * Mark an elapsed pending invitation as expired and release its reserved seat
 * exactly once. The conditional claim serializes against accept/revoke races.
 */
export async function expireWorkspaceInvitationIfDue(
  client: WorkspaceInvitationTransactionClient,
  invitationId: string,
  orgId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const expired = await client.orgInvitation.updateMany({
    where: {
      id: invitationId,
      orgId,
      acceptedAt: null,
      expiresAt: { lte: now },
      seatReserved: true,
    },
    data: { acceptedAt: EXPIRED_INVITATION_SENTINEL, seatReserved: false },
  });

  if (expired.count === 1) {
    await releaseWorkspaceSeat(client, orgId);
  } else {
    // Legacy rows may already have released their seat. Still persist the
    // expiry sentinel so readers do not misreport them as accepted.
    await client.orgInvitation.updateMany({
      where: { id: invitationId, orgId, acceptedAt: null, expiresAt: { lte: now } },
      data: { acceptedAt: EXPIRED_INVITATION_SENTINEL },
    });
  }

  return expired.count === 1;
}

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

  if (released.count === 1) await releaseWorkspaceSeat(client, orgId);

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
