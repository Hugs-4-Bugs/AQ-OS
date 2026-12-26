import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMock, reserveSeatMock } = vi.hoisted(() => ({
  dbMock: {
    orgMember: { findFirst: vi.fn(), findMany: vi.fn() },
    orgInvitation: { count: vi.fn(), findMany: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
    organization: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    $transaction: vi.fn(),
  },
  reserveSeatMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/workspace-access-guard', () => ({ assertActiveWorkspaceAdmin: vi.fn() }));
vi.mock('@/lib/workspace-seat-service', () => ({ reserveWorkspaceSeat: reserveSeatMock }));
vi.mock('@/lib/workspace-invitation-transaction', () => ({
  deletePendingWorkspaceInvitation: vi.fn(),
  updatePendingWorkspaceInvitationRole: vi.fn(),
  expireWorkspaceInvitationIfDue: vi.fn(),
}));

import { createInvitation } from '@/lib/invite-lifecycle-service';

describe('createInvitation normalized duplicate protection', () => {
  const tx = {
    orgMember: { findMany: vi.fn() },
    orgInvitation: { count: vi.fn(), findMany: vi.fn(), create: vi.fn() },
    organization: { findUnique: vi.fn() },
    auditLog: { findFirst: vi.fn(), create: vi.fn() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.orgInvitation.count.mockResolvedValue(0);
    dbMock.orgMember.findFirst.mockResolvedValue({ role: 'owner' });
    dbMock.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Acme' });
    dbMock.user.findUnique.mockResolvedValue({ name: 'Admin', email: 'admin@example.test' });
    dbMock.$transaction.mockImplementation((callback: (client: typeof tx) => unknown) => callback(tx));
    tx.organization.findUnique.mockResolvedValue({ id: 'org-1', seatLimit: 5 });
    tx.orgMember.findMany.mockResolvedValue([]);
    tx.orgInvitation.count.mockResolvedValue(0);
    tx.orgInvitation.findMany.mockResolvedValue([]);
    tx.auditLog.findFirst.mockResolvedValue(null);
    tx.auditLog.create.mockResolvedValue({ id: 'audit-event-1' });
    tx.orgInvitation.create.mockResolvedValue({
      id: 'invite-1',
      orgId: 'org-1',
      email: 'new@example.test',
      role: 'member',
      token: 'opaque',
      invitedBy: 'admin-1',
      acceptedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
  });

  it('rejects an existing member despite case and whitespace differences before reserving a seat', async () => {
    tx.orgMember.findMany.mockResolvedValue([{ user: { email: 'Member@Example.com' } }]);

    await expect(createInvitation({
      orgId: 'org-1',
      email: '  MEMBER@example.COM ',
      role: 'member',
      invitedBy: 'admin-1',
    })).rejects.toThrow('already a member');

    expect(reserveSeatMock).not.toHaveBeenCalled();
    expect(tx.orgInvitation.create).not.toHaveBeenCalled();
  });

  it('rejects a pending invitation despite case and whitespace differences before reserving a seat', async () => {
    tx.orgInvitation.findMany.mockResolvedValue([{ email: 'Member@Example.com' }]);

    await expect(createInvitation({
      orgId: 'org-1',
      email: '  MEMBER@example.COM ',
      role: 'member',
      invitedBy: 'admin-1',
    })).rejects.toThrow('active invitation already exists');

    expect(reserveSeatMock).not.toHaveBeenCalled();
    expect(tx.orgInvitation.create).not.toHaveBeenCalled();
  });
});
