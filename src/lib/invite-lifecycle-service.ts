// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Invite Lifecycle Service
// Phase 6: Create, send, track, remind, expire, revoke invitations
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import crypto from 'crypto';
import { assertInvitationRecipient } from '@/lib/invitation-recipient-guard';
import { assertActiveWorkspaceAdmin } from '@/lib/workspace-access-guard';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';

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
  const { orgId, email, role, invitedBy } = input;

  // Validate role
  if (!['admin', 'member', 'viewer'].includes(role)) {
    throw new Error('Invalid role. Must be admin, member, or viewer');
  }

  // Check if user is already a member
  const existingMember = await db.orgMember.findFirst({
    where: { orgId, user: { email } },
  });
  if (existingMember) {
    throw new Error('This user is already a member of the organization');
  }

  // Check for existing pending invitation
  const existingInvite = await db.orgInvitation.findFirst({
    where: {
      orgId,
      email,
      acceptedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (existingInvite) {
    throw new Error('An active invitation already exists for this email');
  }

  // Check invite limit
  const pendingCount = await db.orgInvitation.count({
    where: {
      orgId,
      acceptedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (pendingCount >= MAX_PENDING_INVITES_PER_ORG) {
    throw new Error(`Maximum pending invitations (${MAX_PENDING_INVITES_PER_ORG}) reached`);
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

    const organization = await tx.organization.findUnique({
      where: { id: orgId },
      select: { id: true, seatLimit: true },
    });
    if (!organization) throw new Error('Organization not found');

    const duplicateInvite = await tx.orgInvitation.findFirst({
      where: {
        orgId,
        email: email.toLowerCase().trim(),
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (duplicateInvite) throw new Error('An active invitation already exists for this email');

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
      const released = await tx.orgInvitation.updateMany({
        where: { id: expired.id, acceptedAt: null, seatReserved: true },
        data: { seatReserved: false },
      });
      if (released.count === 1) {
        await tx.organization.updateMany({
          where: { id: orgId, seatsReserved: { gt: 0 } },
          data: { seatsReserved: { decrement: 1 } },
        });
      }
    }

    await reserveWorkspaceSeat(tx, orgId, organization.seatLimit);

    return tx.orgInvitation.create({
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
 * Send invite email with magic link
 * In production, this would use the email service
 */
export async function sendInviteEmail(invitationId: string): Promise<{ sent: boolean; magicLink: string }> {
  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new Error('Invitation not found');
  }

  if (invitation.acceptedAt) {
    throw new Error('Invitation has already been accepted');
  }

  if (invitation.expiresAt < new Date()) {
    if (invitation.seatReserved) {
      await db.$transaction(async (tx) => {
        const released = await tx.orgInvitation.updateMany({
          where: { id: invitation.id, acceptedAt: null, seatReserved: true },
          data: { seatReserved: false },
        });
        if (released.count === 1) {
          await tx.organization.updateMany({
            where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
            data: { seatsReserved: { decrement: 1 } },
          });
        }
      });
    }
    throw new Error('Invitation has expired');
  }

  // Generate magic link
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '';
  const magicLink = `${baseUrl}/invite/accept?token=${invitation.token}`;

  // In production: send email via email service
  // For now, we log it and return the link for dev purposes
  // PRODUCTION: never log the magic link (contains the invite token — anyone
  // with log access could accept the invite). Log only non-secret metadata.
  console.log(`[Invite Email] Sent to user id: ${invitation.id ?? 'n/a'}, Role: ${invitation.role}`);

  return { sent: true, magicLink };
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
  if (invitation.expiresAt < new Date() && !invitation.acceptedAt) {
    await db.$transaction(async (tx) => {
      const released = await tx.orgInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, seatReserved: true },
        data: { acceptedAt: new Date(0), seatReserved: false },
      });
      if (released.count === 1) {
        await tx.organization.updateMany({
          where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
          data: { seatsReserved: { decrement: 1 } },
        });
      } else {
        await tx.orgInvitation.updateMany({
          where: { id: invitation.id, acceptedAt: null },
          data: { acceptedAt: new Date(0) },
        });
      }
    });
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
  const expiredInvites = await db.orgInvitation.findMany({
    where: {
      acceptedAt: null,
      expiresAt: { lt: new Date() },
      seatReserved: true,
    },
    select: { id: true, orgId: true },
  });

  let releasedCount = 0;
  for (const invitation of expiredInvites) {
    const released = await db.$transaction(async (tx) => {
      const claimed = await tx.orgInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, seatReserved: true },
        data: { seatReserved: false },
      });
      if (claimed.count !== 1) return false;

      await tx.organization.updateMany({
        where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
        data: { seatsReserved: { decrement: 1 } },
      });
      return true;
    });
    if (released) releasedCount++;
  }

  return { expired: releasedCount };
}

/**
 * Revoke an invitation
 */
export async function revokeInvitation(invitationId: string, revokedBy: string): Promise<void> {
  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new Error('Invitation not found');
  }

  if (invitation.acceptedAt) {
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

    const released = await tx.orgInvitation.updateMany({
      where: { id: invitationId, acceptedAt: null, seatReserved: true },
      data: { seatReserved: false },
    });
    if (released.count === 1) {
      await tx.organization.updateMany({
        where: { id: invitation.orgId, seatsReserved: { gt: 0 } },
        data: { seatsReserved: { decrement: 1 } },
      });
    }
    await tx.orgInvitation.delete({ where: { id: invitationId } });
  });
}

/**
 * Handle role change before acceptance
 */
export async function changeInviteRole(
  invitationId: string,
  newRole: InviteRole,
  changedBy: string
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

  if (invitation.acceptedAt) {
    throw new Error('Cannot change role of an accepted invitation');
  }

  if (invitation.expiresAt < new Date()) {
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
    return tx.orgInvitation.update({
      where: { id: invitationId },
      data: { role: newRole },
    });
  });

  return formatInvitation(updated);
}

/**
 * Accept an invitation (called when user clicks magic link)
 */
export async function acceptInvitation(token: string, userId: string): Promise<Invitation> {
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

  if (invitation.acceptedAt) {
    throw new Error('Invitation has already been accepted');
  }

  if (invitation.expiresAt < new Date()) {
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
    return tx.orgInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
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
