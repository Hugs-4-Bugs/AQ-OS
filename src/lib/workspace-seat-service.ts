import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { getFeatureLimit, type PlanType } from '@/lib/entitlement-service';

/**
 * Keep the workspace seat cap aligned with its owner's effective plan.
 *
 * Existing members and already-reserved invitations are grandfathered: a
 * downgrade does not evict people or invalidate invitations. The lower cap
 * blocks new reservations/reactivations until usage falls below the allowance.
 */
export async function syncWorkspaceSeatLimitForOwner(
  ownerId: string,
  plan: string,
): Promise<number> {
  const configuredLimit = getFeatureLimit(plan as PlanType, 'team_members');
  const seatLimit = typeof configuredLimit === 'number' && configuredLimit > 0
    ? configuredLimit
    : 1;

  const result = await db.organization.updateMany({
    where: { ownerId },
    data: { seatLimit },
  });

  return result.count;
}


type WorkspaceSeatClient = Pick<Prisma.TransactionClient, 'organization'>;

/**
 * Atomically reserve one seat using the seat cap read in this transaction.
 * Including seatLimit in the predicate prevents a stale pre-read from
 * reserving capacity after a concurrent plan downgrade.
 */
export async function reserveWorkspaceSeat(
  client: WorkspaceSeatClient,
  orgId: string,
  expectedSeatLimit: number,
): Promise<void> {
  const result = await client.organization.updateMany({
    where: {
      id: orgId,
      seatLimit: expectedSeatLimit,
      seatsReserved: { lt: expectedSeatLimit },
    },
    data: { seatsReserved: { increment: 1 } },
  });

  if (result.count !== 1) {
    throw new Error('WORKSPACE_SEAT_LIMIT_REACHED');
  }
}

/** Release exactly one previously-counted active member or pending invite seat. */
export async function releaseWorkspaceSeat(
  client: WorkspaceSeatClient,
  orgId: string,
): Promise<void> {
  const result = await client.organization.updateMany({
    where: { id: orgId, seatsReserved: { gt: 0 } },
    data: { seatsReserved: { decrement: 1 } },
  });
  if (result.count !== 1) {
    throw new Error('WORKSPACE_SEAT_COUNTER_INVARIANT_BROKEN');
  }
}
