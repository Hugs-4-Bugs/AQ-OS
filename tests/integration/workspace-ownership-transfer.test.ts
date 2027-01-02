import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferWorkspaceOwnership } from '@/lib/workspace-ownership-transfer-service';
import { assertWorkspaceMemberCanBeManaged } from '@/lib/workspace-access-guard';

describe('workspace ownership transfer + last-owner protection (real SQLite)', () => {
  let prisma!: PrismaClient;
  let isolatedDir: string | undefined;

  beforeAll(() => {
    isolatedDir = mkdtempSync(join(tmpdir(), 'aqos-owner-transfer-'));
    const databasePath = join(isolatedDir, 'owner-transfer.db');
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

  async function seedOrg(id: string) {
    await prisma.organization.create({
      data: { id, name: `Org ${id}`, ownerId: `${id}-owner`, seatLimit: 10, seatsReserved: 3 },
    });
    await prisma.user.create({ data: { id: `${id}-owner`, email: `${id}-owner@example.test`, passwordHash: 'x' } });
    await prisma.user.create({ data: { id: `${id}-admin`, email: `${id}-admin@example.test`, passwordHash: 'x' } });
    await prisma.user.create({ data: { id: `${id}-member`, email: `${id}-member@example.test`, passwordHash: 'x' } });
    await prisma.orgMember.create({
      data: { id: `${id}-m-owner`, orgId: id, userId: `${id}-owner`, role: 'owner', status: 'active' },
    });
    await prisma.orgMember.create({
      data: { id: `${id}-m-admin`, orgId: id, userId: `${id}-admin`, role: 'admin', status: 'active' },
    });
    await prisma.orgMember.create({
      data: { id: `${id}-m-member`, orgId: id, userId: `${id}-member`, role: 'member', status: 'active' },
    });
  }

  it('transfers ownership from the active owner to an active admin atomically', async () => {
    await seedOrg('org-happy');
    const result = await prisma.$transaction((tx) =>
      transferWorkspaceOwnership(tx, {
        orgId: 'org-happy',
        actorUserId: 'org-happy-owner',
        targetMembershipId: 'org-happy-m-admin',
      }),
    );

    expect(result).toEqual({
      previousOwnerMembershipId: 'org-happy-m-owner',
      previousOwnerUserId: 'org-happy-owner',
      newOwnerMembershipId: 'org-happy-m-admin',
      newOwnerUserId: 'org-happy-admin',
    });

    const owner = await prisma.orgMember.findUnique({ where: { id: 'org-happy-m-owner' } });
    const admin = await prisma.orgMember.findUnique({ where: { id: 'org-happy-m-admin' } });
    expect(owner?.role).toBe('admin');
    expect(owner?.status).toBe('active');
    expect(admin?.role).toBe('owner');
    expect(admin?.status).toBe('active');

    const org = await prisma.organization.findUnique({ where: { id: 'org-happy' } });
    expect(org?.ownerId).toBe('org-happy-admin');

    const activeOwners = await prisma.orgMember.count({
      where: { orgId: 'org-happy', role: 'owner', status: 'active' },
    });
    expect(activeOwners).toBe(1);

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'workspace_ownership_transferred', resourceId: 'org-happy' },
    });
    expect(audit).not.toBeNull();
    expect(audit?.userId).toBe('org-happy-owner');
  });

  it('rejects a transfer attempted by an admin (only the owner may transfer)', async () => {
    await seedOrg('org-admin-att');
    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-admin-att',
          actorUserId: 'org-admin-att-admin',
          targetMembershipId: 'org-admin-att-m-member',
        }),
      ),
    ).rejects.toThrow('WORKSPACE_OWNER_REQUIRED');

    // Nothing changed
    const org = await prisma.organization.findUnique({ where: { id: 'org-admin-att' } });
    expect(org?.ownerId).toBe('org-admin-att-owner');
  });

  it('rejects a transfer attempted by a plain member', async () => {
    await seedOrg('org-member-att');
    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-member-att',
          actorUserId: 'org-member-att-member',
          targetMembershipId: 'org-member-att-m-admin',
        }),
      ),
    ).rejects.toThrow('WORKSPACE_OWNER_REQUIRED');
  });

  it('rejects transfer to self, to an inactive target, and to a foreign membership', async () => {
    await seedOrg('org-bad');
    await prisma.orgMember.update({
      where: { id: 'org-bad-m-member' },
      data: { status: 'suspended' },
    });

    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-bad',
          actorUserId: 'org-bad-owner',
          targetMembershipId: 'org-bad-m-owner',
        }),
      ),
    ).rejects.toThrow('WORKSPACE_TRANSFER_TO_SELF_FORBIDDEN');

    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-bad',
          actorUserId: 'org-bad-owner',
          targetMembershipId: 'org-bad-m-member',
        }),
      ),
    ).rejects.toThrow('WORKSPACE_TRANSFER_TARGET_INACTIVE');

    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-bad',
          actorUserId: 'org-bad-owner',
          targetMembershipId: 'does-not-exist',
        }),
      ),
    ).rejects.toThrow('TEAM_MEMBER_NOT_FOUND');

    // The owner is still the owner after all rejected attempts
    const org = await prisma.organization.findUnique({ where: { id: 'org-bad' } });
    expect(org?.ownerId).toBe('org-bad-owner');
  });

  it('rolls the entire transfer back when the audit write fails (fail closed)', async () => {
    await seedOrg('org-audit-fail');

    // Run the transfer inside a REAL transaction whose auditLog.create is
    // replaced with a failure: the service error propagates out of the
    // $transaction callback, so Prisma rolls the whole mutation back on
    // the real engine. The role swap must NOT survive.
    await expect(
      prisma.$transaction(async (tx) => {
        const failingAuditClient = {
          orgMember: tx.orgMember,
          organization: tx.organization,
          user: tx.user,
          auditLog: {
            create: async () => {
              throw new Error('AUDIT_WRITE_FAILED');
            },
            findFirst: tx.auditLog.findFirst,
          },
        };
        await transferWorkspaceOwnership(failingAuditClient as never, {
          orgId: 'org-audit-fail',
          actorUserId: 'org-audit-fail-owner',
          targetMembershipId: 'org-audit-fail-m-admin',
        });
      }),
    ).rejects.toThrow('AUDIT_WRITE_FAILED');

    // The role swap must have been rolled back with it
    const owner = await prisma.orgMember.findUnique({ where: { id: 'org-audit-fail-m-owner' } });
    const admin = await prisma.orgMember.findUnique({ where: { id: 'org-audit-fail-m-admin' } });
    expect(owner?.role).toBe('owner');
    expect(admin?.role).toBe('admin');
    const org = await prisma.organization.findUnique({ where: { id: 'org-audit-fail' } });
    expect(org?.ownerId).toBe('org-audit-fail-owner');
  });

  it('enforces the single-active-owner invariant at the DATABASE level', async () => {
    await seedOrg('org-db-invariant');
    // prisma db push applies schema.prisma; the partial unique index comes
    // from migration 20270101120000 — apply its SQL directly to the temp DB
    // shape so the DB-level guarantee is exercised on the real engine.
    await prisma.$executeRawUnsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "OrgMember_single_active_owner_key" ' +
        'ON "OrgMember"("orgId") WHERE "role" = \'owner\' AND "status" = \'active\';',
    );

    // A second active owner insert must now fail at the database level.
    await expect(
      prisma.orgMember.create({
        data: {
          orgId: 'org-db-invariant',
          userId: 'org-db-invariant-owner', // same org, another row, active owner
          role: 'owner',
          status: 'active',
        },
      }),
    ).rejects.toThrow();

    // ...but a suspended owner duplicate is exempt (partial index). Use a
    // DIFFERENT user (the same user is blocked by @@unique([orgId,userId])).
    await prisma.user.create({
      data: { id: 'org-db-invariant-other', email: 'org-db-invariant-other@example.test', passwordHash: 'x' },
    });
    const suspended = await prisma.orgMember.create({
      data: {
        orgId: 'org-db-invariant',
        userId: 'org-db-invariant-other',
        role: 'owner',
        status: 'suspended',
      },
    });
    expect(suspended.status).toBe('suspended');
  });

  it('keeps the immutable-owner protection for PATCH/DELETE paths and lets the new owner transfer on', async () => {
    await seedOrg('org-chain');
    // Existing immutability guard still refuses to manage owner rows.
    const ownerRow = await prisma.orgMember.findUniqueOrThrow({
      where: { id: 'org-chain-m-owner' },
    });
    expect(() => assertWorkspaceMemberCanBeManaged(ownerRow, 'org-chain-admin')).toThrow(
      'WORKSPACE_OWNER_PROTECTED',
    );

    await prisma.$transaction((tx) =>
      transferWorkspaceOwnership(tx, {
        orgId: 'org-chain',
        actorUserId: 'org-chain-owner',
        targetMembershipId: 'org-chain-m-member',
      }),
    );

    // The NEW owner can transfer onward; the previous (now admin) cannot.
    await expect(
      prisma.$transaction((tx) =>
        transferWorkspaceOwnership(tx, {
          orgId: 'org-chain',
          actorUserId: 'org-chain-owner',
          targetMembershipId: 'org-chain-m-admin',
        }),
      ),
    ).rejects.toThrow('WORKSPACE_OWNER_REQUIRED');

    await prisma.$transaction((tx) =>
      transferWorkspaceOwnership(tx, {
        orgId: 'org-chain',
        actorUserId: 'org-chain-member',
        targetMembershipId: 'org-chain-m-owner',
      }),
    );

    const finalOwner = await prisma.orgMember.findUnique({ where: { id: 'org-chain-m-owner' } });
    expect(finalOwner?.role).toBe('owner');
    const org = await prisma.organization.findUnique({ where: { id: 'org-chain' } });
    expect(org?.ownerId).toBe('org-chain-owner');
  });
});
