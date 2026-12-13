import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertActiveWorkspaceAdmin, assertActiveWorkspaceMember } from '@/lib/workspace-access-guard';
import { updateOrgBranding } from '@/lib/org-branding-service';
import { deletePendingWorkspaceInvitation, updatePendingWorkspaceInvitationRole } from '@/lib/workspace-invitation-transaction';
import { reserveWorkspaceSeat } from '@/lib/workspace-seat-service';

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
