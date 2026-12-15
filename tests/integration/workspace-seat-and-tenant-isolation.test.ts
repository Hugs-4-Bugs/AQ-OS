import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertActiveWorkspaceAdmin, assertActiveWorkspaceMember } from '@/lib/workspace-access-guard';
import { updateOrgBranding } from '@/lib/org-branding-service';
import { deletePendingWorkspaceInvitation, updatePendingWorkspaceInvitationRole, expireWorkspaceInvitationIfDue } from '@/lib/workspace-invitation-transaction';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';
import { updateWorkspaceMembership } from '@/lib/workspace-membership-service';

describe('workspace seat and tenant isolation (real SQLite)', () => {
  let prisma!: PrismaClient;
  let isolatedDir: string | undefined;

  beforeAll(() => {
    isolatedDir = mkdtempSync(join(tmpdir(), 'aqos-workspace-phase1-'));
    const databasePath = join(isolatedDir, 'phase1.db');
    const databaseUrl = `file:${databasePath}`;

    // Build a disposable schema in a unique temp directory. Never read or
    // write the developer's configured DATABASE_URL or repository database.
    execFileSync(
      'npx',
      ['prisma', 'db', 'push', '--schema=prisma/schema.prisma', '--skip-generate'],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: 'pipe',
      },
    );

    prisma = new PrismaClient({
      datasources: { db: { url: databaseUrl } },
    });
  }, 120_000);

  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
    if (isolatedDir) rmSync(isolatedDir, { recursive: true, force: true });
  });

  it('allows only one of two concurrent reservations to consume the final seat', async () => {
    await prisma.organization.create({
      data: {
        id: 'seat-race-org',
        name: 'Seat Race Workspace',
        ownerId: 'seat-race-owner',
        seatLimit: 3,
        seatsReserved: 2,
      },
    });

    const results = await Promise.allSettled([
      reserveWorkspaceSeat(prisma as never, 'seat-race-org', 3),
      reserveWorkspaceSeat(prisma as never, 'seat-race-org', 3),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toBeDefined();
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toMatchObject({ message: 'WORKSPACE_SEAT_LIMIT_REACHED' });
    }

    const organization = await prisma.organization.findUnique({
      where: { id: 'seat-race-org' },
      select: { seatLimit: true, seatsReserved: true },
    });
    expect(organization).toEqual({ seatLimit: 3, seatsReserved: 3 });
  });

  it('rejects a stale seat-cap read after a concurrent plan downgrade', async () => {
    await prisma.organization.create({
      data: {
        id: 'seat-downgrade-org',
        name: 'Downgraded Workspace',
        ownerId: 'seat-downgrade-owner',
        seatLimit: 1,
        seatsReserved: 1,
      },
    });

    await expect(reserveWorkspaceSeat(prisma as never, 'seat-downgrade-org', 3))
      .rejects.toThrow('WORKSPACE_SEAT_LIMIT_REACHED');

    const organization = await prisma.organization.findUnique({
      where: { id: 'seat-downgrade-org' },
      select: { seatLimit: true, seatsReserved: true },
    });
    expect(organization).toEqual({ seatLimit: 1, seatsReserved: 1 });
  });

  it('does not authorize a workspace admin through a different workspace membership', async () => {
    await prisma.user.create({
      data: {
        id: 'tenant-isolation-user',
        email: 'tenant-isolation@example.test',
        name: 'Tenant Isolation User',
      },
    });
    await prisma.organization.create({
      data: { id: 'tenant-workspace-a', name: 'Workspace A', ownerId: 'owner-a' },
    });
    await prisma.organization.create({
      data: { id: 'tenant-workspace-b', name: 'Workspace B', ownerId: 'owner-b' },
    });
    await prisma.orgMember.create({
      data: {
        orgId: 'tenant-workspace-b',
        userId: 'tenant-isolation-user',
        role: 'admin',
        status: 'active',
      },
    });

    await expect(assertActiveWorkspaceAdmin(
      prisma as never,
      'tenant-workspace-a',
      'tenant-isolation-user',
    )).rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');

    await expect(assertActiveWorkspaceAdmin(
      prisma as never,
      'tenant-workspace-b',
      'tenant-isolation-user',
    )).resolves.toEqual({ role: 'admin' });
  });

  it('expires pending invitations and releases their seat exactly once', async () => {
    await prisma.user.create({ data: { id: 'invite-expiry-owner', email: 'invite-expiry-owner@example.test', name: 'Expiry Owner' } });
    await prisma.organization.create({ data: { id: 'invite-expiry-org', name: 'Invitation Expiry Workspace', ownerId: 'invite-expiry-owner', seatLimit: 5, seatsReserved: 2 } });
    await prisma.orgMember.create({ data: { orgId: 'invite-expiry-org', userId: 'invite-expiry-owner', role: 'owner', status: 'active' } });
    await prisma.orgInvitation.create({ data: { id: 'invite-expiry-pending', orgId: 'invite-expiry-org', email: 'expired@example.test', role: 'member', token: 'invite-expiry-token', invitedBy: 'invite-expiry-owner', expiresAt: new Date(Date.now() - 60_000), seatReserved: true } });

    const first = await prisma.$transaction((tx) => expireWorkspaceInvitationIfDue(tx as never, 'invite-expiry-pending', 'invite-expiry-org'));
    expect(first).toBe(true);
    const expired = await prisma.orgInvitation.findUnique({ where: { id: 'invite-expiry-pending' } });
    expect(expired?.acceptedAt).toEqual(new Date(0));
    expect(expired?.seatReserved).toBe(false);
    expect((await prisma.organization.findUnique({ where: { id: 'invite-expiry-org' } }))?.seatsReserved).toBe(1);

    const second = await prisma.$transaction((tx) => expireWorkspaceInvitationIfDue(tx as never, 'invite-expiry-pending', 'invite-expiry-org'));
    expect(second).toBe(false);
    expect((await prisma.organization.findUnique({ where: { id: 'invite-expiry-org' } }))?.seatsReserved).toBe(1);

    // The expiry sentinel is removable, but deleting it must not release a
    // second seat because the reservation was already consumed by expiry.
    await prisma.$transaction((tx) =>
      deletePendingWorkspaceInvitation(tx as never, 'invite-expiry-pending', 'invite-expiry-org'),
    );
    expect(await prisma.orgInvitation.findUnique({ where: { id: 'invite-expiry-pending' } })).toBeNull();
    expect((await prisma.organization.findUnique({ where: { id: 'invite-expiry-org' } }))?.seatsReserved).toBe(1);
  });

  it('serializes invitation revoke and role changes against acceptance state', async () => {
    await prisma.user.create({ data: { id: 'invite-tx-owner', email: 'invite-tx-owner@example.test', name: 'Invite Owner' } });
    await prisma.organization.create({ data: { id: 'invite-tx-org', name: 'Invitation Transaction Workspace', ownerId: 'invite-tx-owner', seatLimit: 5, seatsReserved: 2 } });
    await prisma.orgMember.create({ data: { orgId: 'invite-tx-org', userId: 'invite-tx-owner', role: 'owner', status: 'active' } });
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await prisma.orgInvitation.create({ data: { id: 'invite-tx-pending', orgId: 'invite-tx-org', email: 'pending@example.test', role: 'member', token: 'invite-tx-pending-token', invitedBy: 'invite-tx-owner', expiresAt, seatReserved: true } });

    const changed = await prisma.$transaction((tx) => updatePendingWorkspaceInvitationRole(tx as never, 'invite-tx-pending', 'invite-tx-org', 'admin'));
    expect(changed.role).toBe('admin');
    await prisma.$transaction((tx) => deletePendingWorkspaceInvitation(tx as never, 'invite-tx-pending', 'invite-tx-org'));
    expect(await prisma.orgInvitation.findUnique({ where: { id: 'invite-tx-pending' } })).toBeNull();
    expect((await prisma.organization.findUnique({ where: { id: 'invite-tx-org' } }))?.seatsReserved).toBe(1);

    await prisma.orgInvitation.create({ data: { id: 'invite-tx-accepted', orgId: 'invite-tx-org', email: 'accepted@example.test', role: 'member', token: 'invite-tx-accepted-token', invitedBy: 'invite-tx-owner', expiresAt, acceptedAt: new Date(), seatReserved: false } });
    const before = await prisma.organization.findUnique({ where: { id: 'invite-tx-org' }, select: { seatsReserved: true } });
    await expect(prisma.$transaction((tx) => deletePendingWorkspaceInvitation(tx as never, 'invite-tx-accepted', 'invite-tx-org'))).rejects.toThrow('INVITATION_NOT_PENDING');
    expect(await prisma.orgInvitation.findUnique({ where: { id: 'invite-tx-accepted' } })).not.toBeNull();
    expect(await prisma.organization.findUnique({ where: { id: 'invite-tx-org' }, select: { seatsReserved: true } })).toEqual(before);
    await expect(prisma.$transaction((tx) => updatePendingWorkspaceInvitationRole(tx as never, 'invite-tx-accepted', 'invite-tx-org', 'admin'))).rejects.toThrow('INVITATION_NOT_PENDING');
  });

  it('releases and reserves exactly one seat across membership lifecycle transitions', async () => {
    await prisma.user.create({
      data: { id: 'membership-lifecycle-owner', email: 'membership-lifecycle-owner@example.test', name: 'Lifecycle Owner', orgId: 'membership-lifecycle-org' },
    });
    await prisma.user.create({
      data: { id: 'membership-lifecycle-member', email: 'membership-lifecycle-member@example.test', name: 'Lifecycle Member', orgId: 'membership-lifecycle-org' },
    });
    await prisma.organization.create({
      data: { id: 'membership-lifecycle-org', name: 'Membership Lifecycle Workspace', ownerId: 'membership-lifecycle-owner', seatLimit: 3, seatsReserved: 2 },
    });
    await prisma.orgMember.create({
      data: { id: 'membership-lifecycle-owner-row', orgId: 'membership-lifecycle-org', userId: 'membership-lifecycle-owner', role: 'owner', status: 'active' },
    });
    await prisma.orgMember.create({
      data: { id: 'membership-lifecycle-member-row', orgId: 'membership-lifecycle-org', userId: 'membership-lifecycle-member', role: 'member', status: 'active' },
    });

    const suspend = () => prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'membership-lifecycle-org', 'membership-lifecycle-member-row', 'membership-lifecycle-owner', { status: 'suspended' }),
    );
    const first = await suspend();
    expect(first.status).toBe('suspended');
    expect((await prisma.organization.findUnique({ where: { id: 'membership-lifecycle-org' } }))?.seatsReserved).toBe(1);
    expect((await prisma.user.findUnique({ where: { id: 'membership-lifecycle-member' } }))?.orgId).toBeNull();

    // Changing an already non-active member to deactivated must not release a
    // second seat; role-only changes must not affect the counter either.
    const deactivated = await prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'membership-lifecycle-org', 'membership-lifecycle-member-row', 'membership-lifecycle-owner', { status: 'deactivated' }),
    );
    expect(deactivated.status).toBe('deactivated');
    await prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'membership-lifecycle-org', 'membership-lifecycle-member-row', 'membership-lifecycle-owner', { role: 'viewer' }),
    );
    expect((await prisma.organization.findUnique({ where: { id: 'membership-lifecycle-org' } }))?.seatsReserved).toBe(1);

    const reactivated = await prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'membership-lifecycle-org', 'membership-lifecycle-member-row', 'membership-lifecycle-owner', { status: 'active' }),
    );
    expect(reactivated.status).toBe('active');
    expect(reactivated.role).toBe('viewer');
    expect((await prisma.organization.findUnique({ where: { id: 'membership-lifecycle-org' } }))?.seatsReserved).toBe(2);
    expect((await prisma.user.findUnique({ where: { id: 'membership-lifecycle-member' } }))?.orgId).toBe('membership-lifecycle-org');

    const concurrent = await Promise.allSettled([suspend(), suspend()]);
    expect(concurrent.some((result) => result.status === 'fulfilled')).toBe(true);
    const finalMembership = await prisma.orgMember.findUnique({ where: { id: 'membership-lifecycle-member-row' } });
    expect(finalMembership?.status).toBe('suspended');
    expect((await prisma.organization.findUnique({ where: { id: 'membership-lifecycle-org' } }))?.seatsReserved).toBe(1);
  });


  it('protects the immutable owner membership from lifecycle mutation', async () => {
    await prisma.user.create({
      data: { id: 'owner-guard-user', email: 'owner-guard@example.test', name: 'Owner Guard', orgId: 'owner-guard-org' },
    });
    await prisma.organization.create({
      data: { id: 'owner-guard-org', name: 'Owner Guard Workspace', ownerId: 'owner-guard-user', seatsReserved: 1 },
    });
    await prisma.orgMember.create({
      data: { id: 'owner-guard-row', orgId: 'owner-guard-org', userId: 'owner-guard-user', role: 'owner', status: 'active' },
    });

    await expect(prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'owner-guard-org', 'owner-guard-row', 'different-admin', { status: 'deactivated' }),
    )).rejects.toThrow('WORKSPACE_OWNER_PROTECTED');

    expect(await prisma.orgMember.findUnique({ where: { id: 'owner-guard-row' }, select: { role: true, status: true } }))
      .toEqual({ role: 'owner', status: 'active' });
    expect((await prisma.organization.findUnique({ where: { id: 'owner-guard-org' } }))?.seatsReserved).toBe(1);
  });

  it('cannot mutate a membership by supplying a different workspace id', async () => {
    await prisma.user.create({
      data: { id: 'cross-org-member', email: 'cross-org-member@example.test', name: 'Cross Org Member', orgId: 'cross-org-b' },
    });
    await prisma.organization.create({ data: { id: 'cross-org-a', name: 'Workspace A', ownerId: 'owner-a' } });
    await prisma.organization.create({ data: { id: 'cross-org-b', name: 'Workspace B', ownerId: 'owner-b', seatsReserved: 1 } });
    await prisma.orgMember.create({
      data: { id: 'cross-org-membership', orgId: 'cross-org-b', userId: 'cross-org-member', role: 'member', status: 'active' },
    });

    await expect(prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'cross-org-a', 'cross-org-membership', 'admin-a', { role: 'admin' }),
    )).rejects.toThrow('TEAM_MEMBER_NOT_FOUND');

    expect(await prisma.orgMember.findUnique({ where: { id: 'cross-org-membership' }, select: { orgId: true, role: true, status: true } }))
      .toEqual({ orgId: 'cross-org-b', role: 'member', status: 'active' });
    expect((await prisma.organization.findUnique({ where: { id: 'cross-org-b' } }))?.seatsReserved).toBe(1);
  });

  it('does not reactivate a user who already has an active membership in another workspace', async () => {
    await prisma.user.create({
      data: { id: 'multi-org-user', email: 'multi-org-user@example.test', name: 'Multi Org User', orgId: 'multi-org-b' },
    });
    await prisma.organization.create({ data: { id: 'multi-org-a', name: 'Workspace A', ownerId: 'owner-a', seatsReserved: 1 } });
    await prisma.organization.create({ data: { id: 'multi-org-b', name: 'Workspace B', ownerId: 'owner-b', seatsReserved: 1 } });
    await prisma.orgMember.create({
      data: { id: 'multi-org-suspended', orgId: 'multi-org-a', userId: 'multi-org-user', role: 'member', status: 'suspended' },
    });
    await prisma.orgMember.create({
      data: { id: 'multi-org-active', orgId: 'multi-org-b', userId: 'multi-org-user', role: 'member', status: 'active' },
    });

    await expect(prisma.$transaction((tx) =>
      updateWorkspaceMembership(tx as never, 'multi-org-a', 'multi-org-suspended', 'admin-a', { status: 'active' }),
    )).rejects.toThrow('USER_ALREADY_IN_ANOTHER_WORKSPACE');

    expect(await prisma.orgMember.findUnique({ where: { id: 'multi-org-suspended' }, select: { status: true } }))
      .toEqual({ status: 'suspended' });
    expect((await prisma.organization.findUnique({ where: { id: 'multi-org-a' } }))?.seatsReserved).toBe(1);
    expect((await prisma.organization.findUnique({ where: { id: 'multi-org-b' } }))?.seatsReserved).toBe(1);
  });

});


describe('workspace settings authorization transaction (real SQLite)', () => {
 let prisma!: PrismaClient; let isolatedDir: string | undefined;
 beforeAll(() => {
  isolatedDir=mkdtempSync(join(tmpdir(),'aqos-workspace-settings-'));
  const databaseUrl=`file:${join(isolatedDir,'settings.db')}`;
  execFileSync('npx',['prisma','db','push','--schema=prisma/schema.prisma','--skip-generate'],{cwd:process.cwd(),env:{...process.env,DATABASE_URL:databaseUrl},stdio:'pipe'});
  prisma=new PrismaClient({datasources:{db:{url:databaseUrl}}});
 },120_000);
 afterAll(async()=>{if(prisma)await prisma.$disconnect();if(isolatedDir)rmSync(isolatedDir,{recursive:true,force:true});});
 it('requires active membership to read and active admin authorization in the same transaction to write',async()=>{
  await prisma.user.create({data:{id:'settings-admin',email:'settings-admin@example.test',name:'Settings Admin'}});
  await prisma.organization.create({data:{id:'settings-org',name:'Settings Workspace',ownerId:'settings-admin'}});
  await prisma.orgMember.create({data:{orgId:'settings-org',userId:'settings-admin',role:'admin',status:'active'}});
  await expect(assertActiveWorkspaceMember(prisma as never,'settings-org','settings-admin')).resolves.toEqual({role:'admin'});
  await prisma.$transaction(async tx=>{await assertActiveWorkspaceAdmin(tx as never,'settings-org','settings-admin');await updateOrgBranding('settings-org',{primaryColor:'#123456'},tx as never);});
  expect((await prisma.organization.findUnique({where:{id:'settings-org'}}))?.branding).toContain('#123456');
  await prisma.orgMember.updateMany({where:{orgId:'settings-org',userId:'settings-admin'},data:{role:'member'}});
  await expect(prisma.$transaction(async tx=>{await assertActiveWorkspaceAdmin(tx as never,'settings-org','settings-admin');await updateOrgBranding('settings-org',{primaryColor:'#abcdef'},tx as never);})).rejects.toThrow('WORKSPACE_ADMIN_REQUIRED');
  expect((await prisma.organization.findUnique({where:{id:'settings-org'}}))?.branding).toContain('#123456');
  await prisma.orgMember.updateMany({where:{orgId:'settings-org',userId:'settings-admin'},data:{status:'suspended'}});
  await expect(assertActiveWorkspaceMember(prisma as never,'settings-org','settings-admin')).rejects.toThrow('WORKSPACE_MEMBER_REQUIRED');
 });
});
