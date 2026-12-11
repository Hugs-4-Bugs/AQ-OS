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
