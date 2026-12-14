import { afterEach, describe, expect, it, vi } from 'vitest';

const { sendWorkspaceInvitationEmailMock } = vi.hoisted(() => ({
  sendWorkspaceInvitationEmailMock: vi.fn(),
}));

vi.mock('@/lib/workspace-invitation-email', () => ({
  sendWorkspaceInvitationEmail: sendWorkspaceInvitationEmailMock,
}));

import { db } from '@/lib/db';
import {
  acceptInvitation,
  createInvitation,
  sendInviteEmail,
} from '@/lib/invite-lifecycle-service';

const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];

async function createWorkspaceFixture() {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerId = `invite-owner-${suffix}`;
  const orgId = `invite-org-${suffix}`;
  const ownerEmail = `owner-${suffix}@example.test`;

  await db.user.create({
    data: { id: ownerId, email: ownerEmail, name: 'Workspace Owner', emailVerified: true },
  });
  createdUserIds.push(ownerId);

  await db.organization.create({
    data: {
      id: orgId,
      name: 'Invitation Integration Workspace',
      ownerId,
      seatLimit: 5,
      seatsReserved: 1,
    },
  });
  createdOrgIds.push(orgId);

  await db.orgMember.create({
    data: { orgId, userId: ownerId, role: 'owner', status: 'active' },
  });

  return { ownerId, orgId, suffix };
}

async function createUser(id: string, email: string) {
  await db.user.create({
    data: { id, email, name: 'Invitation Test User', emailVerified: true },
  });
  createdUserIds.push(id);
}

afterEach(async () => {
  sendWorkspaceInvitationEmailMock.mockReset();
  for (const orgId of createdOrgIds.splice(0)) {
    await db.organization.deleteMany({ where: { id: orgId } });
  }
  for (const userId of createdUserIds.splice(0)) {
    await db.user.deleteMany({ where: { id: userId } });
  }
});

describe('workspace invitation lifecycle integration (isolated SQLite)', () => {
  it('creates and delivers an invitation, rejects a different email, then accepts only for the invited account', async () => {
    const { ownerId, orgId, suffix } = await createWorkspaceFixture();
    const invitedEmail = `member-${suffix}@example.test`;
    const invitedUserId = `invite-member-${suffix}`;
    const unrelatedUserId = `invite-unrelated-${suffix}`;
    await createUser(invitedUserId, invitedEmail);
    await createUser(unrelatedUserId, `unrelated-${suffix}@example.test`);

    const invitation = await createInvitation({
      orgId,
      email: invitedEmail,
      role: 'member',
      invitedBy: ownerId,
    });

    expect(invitation.email).toBe(invitedEmail);
    expect(invitation.token).toBeTruthy();
    expect(invitation.token).not.toBe(invitation.id);
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(2);

    sendWorkspaceInvitationEmailMock.mockResolvedValue({ sent: true, provider: 'test' });
    const delivery = await sendInviteEmail(invitation.id);
    expect(delivery.sent).toBe(true);
    expect(sendWorkspaceInvitationEmailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: invitedEmail,
      token: invitation.token,
      organizationName: 'Invitation Integration Workspace',
    }));

    await expect(acceptInvitation(invitation.token, unrelatedUserId))
      .rejects.toThrow('INVITATION_EMAIL_MISMATCH');

    const unchangedInvite = await db.orgInvitation.findUniqueOrThrow({ where: { id: invitation.id } });
    expect(unchangedInvite.acceptedAt).toBeNull();
    expect(unchangedInvite.seatReserved).toBe(true);
    expect(await db.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId: unrelatedUserId } },
    })).toBeNull();
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(2);

    const accepted = await acceptInvitation(invitation.token, invitedUserId);
    expect(accepted.status).toBe('accepted');
    expect(await db.orgMember.findUnique({
      where: { orgId_userId: { orgId, userId: invitedUserId } },
    })).toMatchObject({ role: 'member', status: 'active' });
    expect(await db.user.findUniqueOrThrow({ where: { id: invitedUserId } })).toMatchObject({ orgId });
    expect(await db.orgInvitation.findUniqueOrThrow({ where: { id: invitation.id } }))
      .toMatchObject({ seatReserved: false });
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(2);

    await expect(acceptInvitation(invitation.token, invitedUserId))
      .rejects.toThrow('Invitation has already been accepted');
  });

  it('rejects expired invitations and releases their reserved seat only once', async () => {
    const { ownerId, orgId, suffix } = await createWorkspaceFixture();
    const invitationId = `expired-invite-${suffix}`;
    const token = `expired-token-${suffix}`;
    await db.orgInvitation.create({
      data: {
        id: invitationId,
        orgId,
        email: `expired-${suffix}@example.test`,
        role: 'member',
        token,
        invitedBy: ownerId,
        expiresAt: new Date(Date.now() - 60_000),
        seatReserved: true,
      },
    });
    await db.organization.update({ where: { id: orgId }, data: { seatsReserved: 2 } });

    await expect(acceptInvitation(token, ownerId)).rejects.toThrow('Invitation has expired');

    const expired = await db.orgInvitation.findUniqueOrThrow({ where: { id: invitationId } });
    expect(expired.acceptedAt?.getTime()).toBe(0);
    expect(expired.seatReserved).toBe(false);
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(1);
  });

  it('rejects an existing member and a duplicate pending invite without reserving another seat', async () => {
    const { ownerId, orgId, suffix } = await createWorkspaceFixture();
    const memberId = `existing-member-${suffix}`;
    const memberEmail = `existing-${suffix}@example.test`;
    await createUser(memberId, memberEmail);
    await db.orgMember.create({
      data: { orgId, userId: memberId, role: 'member', status: 'active' },
    });
    await db.organization.update({ where: { id: orgId }, data: { seatsReserved: 2 } });

    await expect(createInvitation({
      orgId,
      email: memberEmail.toUpperCase(),
      role: 'member',
      invitedBy: ownerId,
    })).rejects.toThrow('already a member');

    const pendingEmail = `pending-${suffix}@example.test`;
    await db.orgInvitation.create({
      data: {
        orgId,
        email: pendingEmail,
        role: 'member',
        token: `pending-token-${suffix}`,
        invitedBy: ownerId,
        expiresAt: new Date(Date.now() + 60_000),
        seatReserved: true,
      },
    });
    await db.organization.update({ where: { id: orgId }, data: { seatsReserved: 3 } });

    await expect(createInvitation({
      orgId,
      email: `  ${pendingEmail.toUpperCase()}  `,
      role: 'member',
      invitedBy: ownerId,
    })).rejects.toThrow('active invitation already exists');

    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(3);
    expect(await db.orgInvitation.count({ where: { orgId } })).toBe(1);
  });

  it('does not send an invitation email when the configured provider reports failure', async () => {
    const { ownerId, orgId, suffix } = await createWorkspaceFixture();
    const invitation = await createInvitation({
      orgId,
      email: `delivery-failure-${suffix}@example.test`,
      role: 'viewer',
      invitedBy: ownerId,
    });

    sendWorkspaceInvitationEmailMock.mockResolvedValue({ sent: false, error: 'provider unavailable' });
    const delivery = await sendInviteEmail(invitation.id);

    expect(delivery).toMatchObject({ sent: false, error: 'provider unavailable' });
    expect(await db.orgInvitation.findUniqueOrThrow({ where: { id: invitation.id } }))
      .toMatchObject({ seatReserved: true, acceptedAt: null });
    expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).seatsReserved).toBe(2);
  });
});
