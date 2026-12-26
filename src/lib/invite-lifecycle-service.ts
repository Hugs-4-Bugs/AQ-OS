// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Invite Lifecycle Service
// Phase 6: Create, send, track, remind, expire, revoke invitations
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { recordAuditEvent } from '@/lib/security/audit-chain';
import { sendWorkspaceInvitationEmail } from '@/lib/workspace-invitation-email';
import crypto from 'crypto';
import { assertInvitationRecipient, normalizeInvitationEmail } from '@/lib/invitation-recipient-guard';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';
import { deletePendingWorkspaceInvitation, updatePendingWorkspaceInvitationRole, expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';

// ─── Types ───────────────────────────────────────────────────────

export type InviteRole = 'admin' | 'member' | 'viewer';
export type InviteStatus = 'sent' | 'opened' | 'accepted' | 'expired' | 'revoked';

export interface Invitation {
  id: string;
  orgId: string;
  orgName: string;
  email: string;
  role: InviteRole;
  token: string;
  invitedBy: string;
  inviterName: string;
  status: InviteStatus;
  openedAt: Date | null;
  acceptedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

export interface CreateInvitationInput {
  orgId: string;
  email: string;
  role: InviteRole;
  invitedBy: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface InvitationWithDetails extends Invitation {
  orgMemberCount: number;
}

// ─── Constants ───────────────────────────────────────────────────

const INVITE_EXPIRY_DAYS = 7;
const INVITE_REMIND_AFTER_DAYS = 3;
const MAX_PENDING_INVITES_PER_ORG = 50;

// ─── Public API ──────────────────────────────────────────────────

/**
 * Create a new invitation with role selection
 */
export async function createInvitation(input: CreateInvitationInput): Promise<Invitation> {
  const { orgId, email, role, invitedBy, ipAddress, userAgent } = input;

  // Validate role
  if (!['admin', 'member', 'viewer'].includes(role)) {
    throw new Error('Invalid role. Must be admin, member, or viewer');
  }


  // Verify inviter is an org member with admin/owner role
  const inviterMember = await db.orgMember.findFirst({
    where: { orgId, userId: invitedBy, status: 'active' },
  });
  if (!inviterMember || !['owner', 'admin'].includes(inviterMember.role)) {
    throw new Error('Only organization owners and admins can send invitations');
  }

  // Get org details
  const org = await db.organization.findUnique({ where: { id: orgId } });
  if (!org) throw new Error('Organization not found');

  // Get inviter name
  const inviter = await db.user.findUnique({ where: { id: invitedBy } });
  const inviterName = inviter?.name || inviter?.email || 'Unknown';

  // Generate unique token
  const token = crypto.randomBytes(32).toString('hex');

  // Reserve capacity and create the invitation atomically. Pending invites
  // consume seats so concurrent invitations cannot exceed the workspace cap.
  const invitation = await db.$transaction(async (tx) => {
    await assertActiveWorkspaceAdmin(tx, orgId, invitedBy);

    const pendingCount = await tx.orgInvitation.count({
      where: {
        orgId,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    if (pendingCount >= MAX_PENDING_INVITES_PER_ORG) {
      throw new Error(`Maximum pending invitations (${MAX_PENDING_INVITES_PER_ORG}) reached`);
    }

    const organization = await tx.organization.findUnique({
      where: { id: orgId },
      select: { id: true, seatLimit: true },
    });
    if (!organization) throw new Error('Organization not found');

    const normalizedEmail = normalizeInvitationEmail(email);
    const existingMembers = await tx.orgMember.findMany({
      where: { orgId, status: { in: ['active', 'suspended'] } },
      select: { user: { select: { email: true } } },
    });
    if (existingMembers.some((member) => normalizeInvitationEmail(member.user.email) === normalizedEmail)) {
      throw new Error('This user is already a member of the organization');
    }

    const pendingInvitations = await tx.orgInvitation.findMany({
      where: { orgId, acceptedAt: null, expiresAt: { gt: new Date() } },
      select: { email: true },
    });
    if (pendingInvitations.some((invite) => normalizeInvitationEmail(invite.email) === normalizedEmail)) {
      throw new Error('An active invitation already exists for this email');
    }

    const expiredInvites = await tx.orgInvitation.findMany({
      where: {
        orgId,
        acceptedAt: null,
        expiresAt: { lte: new Date() },
        seatReserved: true,
      },
      select: { id: true },
    });
    for (const expired of expiredInvites) {
      await expireWorkspaceInvitationIfDue(tx, expired.id, orgId);
    }

    await reserveWorkspaceSeat(tx, orgId, organization.seatLimit);

    const createdInvitation = await tx.orgInvitation.create({
      data: {
        orgId,
        email: email.toLowerCase().trim(),
        role,
        token,
        invitedBy,
        expiresAt: new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
        seatReserved: true,
      },
    });
    await recordAuditEvent({
      actorId: invitedBy,
      action: 'workspace_invitation_created',
      resource: 'org_invitation',
      resourceId: createdInvitation.id,
      details: { orgId, invitationId: createdInvitation.id, role: createdInvitation.role },
      ipAddress: ipAddress ?? undefined,
      userAgent: userAgent ?? undefined,
    }, tx);
    return createdInvitation;
  });

  return {
    id: invitation.id,
    orgId: invitation.orgId,
    orgName: org.name,
    email: invitation.email,
    role: invitation.role as InviteRole,
    token: invitation.token,
    invitedBy: invitation.invitedBy,
    inviterName,
    status: 'sent',
    openedAt: null,
    acceptedAt: invitation.acceptedAt,
    expiresAt: invitation.expiresAt,
    createdAt: invitation.createdAt,
  };
}

/**
 * Deliver the bearer link only to the invited recipient through the configured
 * real email provider. Never return or log the token/link to API callers.
 */
export async function sendInviteEmail(invitationId: string) {
  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
    include: { organization: { select: { name: true } }, inviter: { select: { name: true, email: true } } },
  });

  if (!invitation) throw new Error('Invitation not found');
  if (invitation.acceptedAt?.getTime() === 0 || invitation.expiresAt <= new Date()) {
    if (!invitation.acceptedAt) {
      await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
    }
    throw new Error('Invitation has expired');
  }
  if (invitation.acceptedAt) throw new Error('Invitation has already been accepted');

  return sendWorkspaceInvitationEmail({
    to: invitation.email,
    token: invitation.token,
    organizationName: invitation.organization.name,
    inviterName: invitation.inviter.name || invitation.inviter.email || 'A workspace administrator',
    role: invitation.role,
  });
}

/**
 * Track invite status: sent → opened → accepted/expired
 */
export async function trackInviteStatus(token: string): Promise<{
  status: InviteStatus;
  invitation: Invitation | null;
}> {
  const invitation = await db.orgInvitation.findUnique({
    where: { token },
  });

  if (!invitation) {
    return { status: 'revoked', invitation: null };
  }

  // Check if expired
  if (invitation.acceptedAt?.getTime() === 0) {
    return { status: 'expired', invitation: await formatInvitation(invitation) };
  }
  if (invitation.expiresAt <= new Date() && !invitation.acceptedAt) {
    await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
    return { status: 'expired', invitation: await formatInvitation({ ...invitation, acceptedAt: new Date(0) }) };
  }

  // Check if accepted
  if (invitation.acceptedAt) {
    return { status: 'accepted', invitation: await formatInvitation(invitation) };
  }

  // Mark as opened (first time tracking)
  return { status: 'opened', invitation: await formatInvitation(invitation) };
}

/**
 * Auto-remind after 3 days
 * Called by a scheduled job or cron
 */
export async function autoRemind(): Promise<{ reminded: number; errors: string[] }> {
  const remindAfter = new Date(Date.now() - INVITE_REMIND_AFTER_DAYS * 24 * 60 * 60 * 1000);
  const errors: string[] = [];
  let reminded = 0;

  // Find invitations that are older than 3 days and haven't been accepted
  const pendingInvites = await db.orgInvitation.findMany({
    where: {
      acceptedAt: null,
      createdAt: { lt: remindAfter },
      expiresAt: { gt: new Date() },
    },
  });

  for (const invite of pendingInvites) {
    try {
      // In production: send reminder email
      console.log(`[Invite Reminder] Reminding ${invite.email} about invitation to org ${invite.orgId}`);
      reminded++;
    } catch (e) {
      errors.push(`Failed to remind ${invite.email}: ${e instanceof Error ? e.message : 'Unknown error'}`);
    }
  }

  return { reminded, errors };
}

/**
 * Auto-expire after 7 days
 * Called by a scheduled job or cron
 */
export async function autoExpire(): Promise<{ expired: number }> {
  const now = new Date();
  const expiredInvites = await db.orgInvitation.findMany({
    where: {
      acceptedAt: null,
      expiresAt: { lte: now },
      seatReserved: true,
    },
    select: { id: true, orgId: true },
  });

  let releasedCount = 0;
  for (const invitation of expiredInvites) {
    const released = await db.$transaction((tx) =>
      expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId, now),
    );
    if (released) releasedCount++;
  }

  return { expired: releasedCount };
}

/**
 * Revoke an invitation
 */
export async function revokeInvitation(
  invitationId: string,
  revokedBy: string,
  auditContext?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<void> {
  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new Error('Invitation not found');
  }

  if (invitation.acceptedAt && invitation.acceptedAt.getTime() !== 0) {
    throw new Error('Cannot revoke an accepted invitation');
  }

  // Verify revoker has permission
  const revokerMember = await db.orgMember.findFirst({
    where: { orgId: invitation.orgId, userId: revokedBy, status: 'active' },
  });
  if (!revokerMember || !['owner', 'admin'].includes(revokerMember.role)) {
    throw new Error('Only organization owners and admins can revoke invitations');
  }

  // Release a pending seat reservation exactly once, then remove the invite.
  await db.$transaction(async (tx) => {
    await assertActiveWorkspaceAdmin(tx, invitation.orgId, revokedBy);

    await deletePendingWorkspaceInvitation(tx, invitationId, invitation.orgId);
    await recordAuditEvent({
      actorId: revokedBy,
      action: 'workspace_invitation_revoked',
      resource: 'org_invitation',
      resourceId: invitationId,
      details: { orgId: invitation.orgId, invitationId, email: invitation.email },
      ipAddress: auditContext?.ipAddress ?? undefined,
      userAgent: auditContext?.userAgent ?? undefined,
    }, tx);
  });
}

/**
 * Handle role change before acceptance
 */
export async function changeInviteRole(
  invitationId: string,
  newRole: InviteRole,
  changedBy: string,
  auditContext?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<Invitation> {
  if (!['admin', 'member', 'viewer'].includes(newRole)) {
    throw new Error('Invalid role. Must be admin, member, or viewer');
  }

  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new Error('Invitation not found');
  }

  if (invitation.acceptedAt?.getTime() === 0) {
    throw new Error('Cannot change role of an expired invitation');
  }
  if (invitation.acceptedAt) {
    throw new Error('Cannot change role of an accepted invitation');
  }

  if (invitation.expiresAt <= new Date()) {
    await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
    throw new Error('Cannot change role of an expired invitation');
  }

  // Verify changer has permission
  const changerMember = await db.orgMember.findFirst({
    where: { orgId: invitation.orgId, userId: changedBy, status: 'active' },
  });
  if (!changerMember || !['owner', 'admin'].includes(changerMember.role)) {
    throw new Error('Only organization owners and admins can change invitation roles');
  }

  const updated = await db.$transaction(async (tx) => {
    await assertActiveWorkspaceAdmin(tx, invitation.orgId, changedBy);
    const changed = await updatePendingWorkspaceInvitationRole(tx, invitationId, invitation.orgId, newRole);
    await recordAuditEvent({
      actorId: changedBy,
      action: 'workspace_invitation_role_changed',
      resource: 'org_invitation',
      resourceId: invitationId,
      details: { orgId: invitation.orgId, invitationId, previousRole: invitation.role, newRole },
      ipAddress: auditContext?.ipAddress ?? undefined,
      userAgent: auditContext?.userAgent ?? undefined,
    }, tx);
    return changed;
  });

  return formatInvitation(updated);
}

/**
 * Accept an invitation (called when user clicks magic link)
 */
export async function acceptInvitation(
  token: string,
  userId: string,
  auditContext?: { ipAddress?: string | null; userAgent?: string | null },
): Promise<Invitation> {
  const invitation = await db.orgInvitation.findUnique({
    where: { token },
  });

  if (!invitation) {
    throw new Error('Invalid invitation token');
  }
  // Reject legacy/poisoned invitations created before role allowlisting.
  if (!['admin', 'member', 'viewer'].includes(invitation.role)) {
    throw new Error('INVALID_INVITATION_ROLE');
  }

  if (invitation.acceptedAt?.getTime() === 0) {
    throw new Error('Invitation has expired');
  }
  if (invitation.acceptedAt) {
    throw new Error('Invitation has already been accepted');
  }

  if (invitation.expiresAt <= new Date()) {
    await db.$transaction((tx) => expireWorkspaceInvitationIfDue(tx, invitation.id, invitation.orgId));
    throw new Error('Invitation has expired');
  }

  const updated = await db.$transaction(async (tx) => {
    // The invitation token alone is not sufficient authorization. The
    // authenticated account must own the invited address and have completed
    // email verification before any seat or membership mutation occurs.
    const acceptingUser = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerified: true },
    });
    assertInvitationRecipient(acceptingUser, invitation.email);

    const activeMembership = await tx.orgMember.findFirst({
      where: { userId, status: 'active' },
    });
    if (activeMembership) {
      throw new Error('You already belong to an organization');
    }

    const claimed = await tx.orgInvitation.updateMany({
      where: {
        id: invitation.id,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
        seatReserved: true,
      },
      data: { acceptedAt: new Date(), seatReserved: false },
    });
    if (claimed.count !== 1) {
      throw new Error('Invitation is no longer valid or its seat reservation was released');
    }

    const priorMembership = await tx.orgMember.findUnique({
      where: { orgId_userId: { orgId: invitation.orgId, userId } },
    });
    if (priorMembership) {
      if (priorMembership.status !== 'deactivated') {
        throw new Error('You are already a member of this organization');
      }
      await tx.orgMember.update({
        where: { id: priorMembership.id },
        data: { role: invitation.role, status: 'active', joinedAt: new Date() },
      });
    } else {
      await tx.orgMember.create({
        data: { orgId: invitation.orgId, userId, role: invitation.role, status: 'active' },
      });
    }

    // Claim the user's single active workspace slot with a conditional
    // write. This serializes concurrent accepts for different workspaces.
    const workspaceClaim = await tx.user.updateMany({
      where: { id: userId, OR: [{ orgId: null }, { orgId: invitation.orgId }] },
      data: { orgId: invitation.orgId },
    });
    if (workspaceClaim.count !== 1) {
      throw new Error('You already belong to another organization');
    }
    const accepted = await tx.orgInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
    await recordAuditEvent({
      actorId: userId,
      action: 'workspace_invitation_accepted',
      resource: 'org_invitation',
      resourceId: invitation.id,
      details: { orgId: invitation.orgId, invitationId: invitation.id },
      ipAddress: auditContext?.ipAddress ?? undefined,
      userAgent: auditContext?.userAgent ?? undefined,
    }, tx);
    return accepted;
  });

  return formatInvitation(updated);
}

/**
 * List all invitations for an organization
 */
export async function listOrgInvitations(orgId: string): Promise<Invitation[]> {
  const invitations = await db.orgInvitation.findMany({
    where: { orgId },
    orderBy: { createdAt: 'desc' },
  });

  return Promise.all(invitations.map(formatInvitation));
}

// ─── Helper ──────────────────────────────────────────────────────

interface RawInvitation {
  id: string;
  orgId: string;
  email: string;
  role: string;
  token: string;
  invitedBy: string;
  expiresAt: Date;
  acceptedAt: Date | null;
  createdAt: Date;
}

async function formatInvitation(inv: RawInvitation): Promise<Invitation> {
  const org = await db.organization.findUnique({ where: { id: inv.orgId } });
  const inviter = await db.user.findUnique({ where: { id: inv.invitedBy } });

  let status: InviteStatus = 'sent';
  if (inv.acceptedAt && inv.acceptedAt.getTime() === 0) {
    status = 'expired';
  } else if (inv.acceptedAt) {
    status = 'accepted';
  } else if (inv.expiresAt < new Date()) {
    status = 'expired';
  }

  return {
    id: inv.id,
    orgId: inv.orgId,
    orgName: org?.name || 'Unknown',
    email: inv.email,
    role: inv.role as InviteRole,
    token: inv.token,
    invitedBy: inv.invitedBy,
    inviterName: inviter?.name || inviter?.email || 'Unknown',
    status,
    openedAt: null,
    acceptedAt: inv.acceptedAt && inv.acceptedAt.getTime() === 0 ? null : inv.acceptedAt,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
  };
}
