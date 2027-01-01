import type { Prisma } from '@prisma/client';
import { recordAuditEvent } from '@/lib/security/audit-chain';

type OwnershipTransferClient = Pick<
  Prisma.TransactionClient,
  'orgMember' | 'organization' | 'user' | 'auditLog'
>;

export interface TransferWorkspaceOwnershipInput {
  orgId: string;
  actorUserId: string;
  targetMembershipId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface TransferWorkspaceOwnershipResult {
  previousOwnerMembershipId: string;
  previousOwnerUserId: string;
  newOwnerMembershipId: string;
  newOwnerUserId: string;
}

/**
 * Transfer workspace ownership from the current active OWNER to another
 * ACTIVE member — the ONLY sanctioned path that changes the owner.
 *
 * Invariants (all enforced inside ONE transaction together with the audit
 * event, so the mutation and its audit record commit or roll back together):
 *
 *  1. Only the active owner may initiate the transfer (admins cannot).
 *  2. The target must be an active, non-owner member of the SAME workspace.
 *  3. Exactly one active owner exists before AND after the transfer:
 *     the actor is demoted to `admin` and the target is promoted to `owner`
 *     through conditional single-winner writes, so a concurrent status/role
 *     change makes the transfer fail cleanly instead of corrupting state.
 *  4. `Organization.ownerId` is updated to the new owner atomically.
 *  5. A `workspace_ownership_transferred` audit event (HIGH severity) is
 *     written in the same transaction — a failed audit write rolls back the
 *     entire transfer (fail-closed, transactional audit logging).
 *  6. The database-level partial unique index
 *     `OrgMember_single_active_owner_key` (migration 20270101120000) is the
 *     final cross-instance guard against two active owners.
 */
export async function transferWorkspaceOwnership(
  client: OwnershipTransferClient,
  input: TransferWorkspaceOwnershipInput,
): Promise<TransferWorkspaceOwnershipResult> {
  const { orgId, actorUserId, targetMembershipId } = input;

  // ── Actor must be the active owner (owners only; admins cannot transfer).
  const actorMembership = await client.orgMember.findFirst({
    where: { orgId, userId: actorUserId, status: 'active' },
    select: { id: true, role: true, userId: true },
  });
  if (!actorMembership || actorMembership.role !== 'owner') {
    throw new Error('WORKSPACE_OWNER_REQUIRED');
  }

  // ── Target must be an active, non-owner member of the same workspace.
  const targetMembership = await client.orgMember.findFirst({
    where: { id: targetMembershipId, orgId },
    select: { id: true, userId: true, role: true, status: true },
  });
  if (!targetMembership) {
    throw new Error('TEAM_MEMBER_NOT_FOUND');
  }
  if (targetMembership.userId === actorUserId) {
    throw new Error('WORKSPACE_TRANSFER_TO_SELF_FORBIDDEN');
  }
  if (targetMembership.role === 'owner') {
    throw new Error('WORKSPACE_TRANSFER_TARGET_IS_OWNER');
  }
  if (targetMembership.status !== 'active') {
    throw new Error('WORKSPACE_TRANSFER_TARGET_INACTIVE');
  }

  // ── Conditional single-winner demotion of the acting owner.
  // Locks the actor's membership row and guarantees the demotion applies to
  // exactly the state that was just authorized; any concurrent role/status
  // change makes this match zero rows and aborts the whole transaction.
  const demoted = await client.orgMember.updateMany({
    where: {
      id: actorMembership.id,
      orgId,
      userId: actorUserId,
      role: 'owner',
      status: 'active',
    },
    data: { role: 'admin' },
  });
  if (demoted.count !== 1) {
    throw new Error('WORKSPACE_MEMBERSHIP_STATE_CHANGED');
  }

  // ── Conditional single-winner promotion of the target member.
  const promoted = await client.orgMember.updateMany({
    where: {
      id: targetMembership.id,
      orgId,
      userId: targetMembership.userId,
      role: targetMembership.role,
      status: 'active',
    },
    data: { role: 'owner' },
  });
  if (promoted.count !== 1) {
    throw new Error('WORKSPACE_MEMBERSHIP_STATE_CHANGED');
  }

  // ── Point the workspace's owner reference at the new owner.
  const orgUpdated = await client.organization.updateMany({
    where: { id: orgId, ownerId: actorUserId },
    data: { ownerId: targetMembership.userId },
  });
  if (orgUpdated.count !== 1) {
    throw new Error('WORKSPACE_MEMBERSHIP_STATE_CHANGED');
  }

  // ── The new owner's user account must be claimed into this workspace.
  // Tolerates a legacy active member whose user.orgId is still NULL (the
  // same OR-claim pattern the membership-activation path uses).
  const claim = await client.user.updateMany({
    where: {
      id: targetMembership.userId,
      OR: [{ orgId }, { orgId: null }],
    },
    data: { orgId },
  });
  if (claim.count !== 1) {
    throw new Error('WORKSPACE_MEMBERSHIP_STATE_CHANGED');
  }

  // ── Defensive invariant read-back: exactly one active owner, and it is
  // the promoted member. (The partial unique index is the DB-level guard;
  // this catches logical drift before the transaction commits.)
  const activeOwners = await client.orgMember.count({
    where: { orgId, role: 'owner', status: 'active' },
  });
  if (activeOwners !== 1) {
    throw new Error('WORKSPACE_OWNER_INVARIANT_VIOLATED');
  }

  // ── Transactional audit event: commits with the mutation or rolls back.
  await recordAuditEvent(
    {
      actorId: actorUserId,
      action: 'workspace_ownership_transferred',
      resource: 'organization',
      resourceId: orgId,
      details: {
        orgId,
        previousOwnerUserId: actorUserId,
        newOwnerUserId: targetMembership.userId,
        previousOwnerMembershipId: actorMembership.id,
        newOwnerMembershipId: targetMembership.id,
      },
      severity: 'HIGH',
      outcome: 'success',
      securityEventType: 'workspace_ownership_transfer',
      ipAddress: input.ipAddress ?? undefined,
      userAgent: input.userAgent ?? undefined,
    },
    client,
  );

  return {
    previousOwnerMembershipId: actorMembership.id,
    previousOwnerUserId: actorUserId,
    newOwnerMembershipId: targetMembership.id,
    newOwnerUserId: targetMembership.userId,
  };
}
