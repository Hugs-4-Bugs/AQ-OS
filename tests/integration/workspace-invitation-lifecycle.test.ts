import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const {
  dbMock,
  authUserMock,
  createInvitationMock,
  sendInviteEmailMock,
  acceptInvitationMock,
} = vi.hoisted(() => ({
  dbMock: {
    orgMember: { findFirst: vi.fn() },
    orgInvitation: { findUnique: vi.fn() },
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown) => callback({})),
  },
  authUserMock: vi.fn(),
  createInvitationMock: vi.fn(),
  sendInviteEmailMock: vi.fn(),
  acceptInvitationMock: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ db: dbMock }));
vi.mock('@/lib/auth', () => ({
  getAuthUser: authUserMock,
  logAuthEvent: vi.fn().mockResolvedValue(undefined),
  getClientIp: vi.fn(() => '127.0.0.1'),
  getUserAgent: vi.fn(() => 'invitation-integration-test'),
}));
vi.mock('@/lib/auth-middleware', () => ({
  withAuth: async (_request: NextRequest, handler: (user: unknown) => Promise<Response>) =>
    handler(authUserMock()),
}));
vi.mock('@/lib/workspace-invitation-transaction', () => ({
  expireWorkspaceInvitationIfDue: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/invite-lifecycle-service', () => ({
  createInvitation: createInvitationMock,
  sendInviteEmail: sendInviteEmailMock,
  acceptInvitation: acceptInvitationMock,
}));

import { POST as createOrgInvitation } from '@/app/api/settings/org/invites/route';
import { POST as acceptTeamInvitation } from '@/app/api/team/invite/[token]/route';

const owner = {
  id: 'workspace-owner',
  email: 'owner@example.test',
  name: 'Workspace Owner',
  orgId: 'workspace-a',
  emailVerified: true,
  role: 'owner',
};
const pendingInvitation = {
  id: 'invitation-1',
  orgId: 'workspace-a',
  email: 'invited@example.test',
  role: 'member',
  token: 'opaque-bearer-token',
  invitedBy: owner.id,
  expiresAt: new Date(Date.now() + 60_000),
  acceptedAt: null,
};

function postRequest(url: string, body: Record<string, unknown> = {}) {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('workspace invitation API integration contracts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUserMock.mockReturnValue(owner);
    dbMock.orgMember.findFirst.mockResolvedValue({ role: 'owner', status: 'active' });
    dbMock.orgInvitation.findUnique.mockResolvedValue(pendingInvitation);
    createInvitationMock.mockResolvedValue(pendingInvitation);
    sendInviteEmailMock.mockResolvedValue({ sent: true, provider: 'test' });
    acceptInvitationMock.mockResolvedValue({ ...pendingInvitation, status: 'accepted' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates an invitation, dispatches recipient delivery, and never exposes the bearer token in the API response', async () => {
    const response = await createOrgInvitation(postRequest(
      'http://localhost/api/settings/org/invites',
      { email: pendingInvitation.email, role: 'member' },
    ));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.emailSent).toBe(true);
    expect(body.invitation).toMatchObject({ id: pendingInvitation.id, email: pendingInvitation.email });
    expect(JSON.stringify(body)).not.toContain(pendingInvitation.token);
    expect(sendInviteEmailMock).toHaveBeenCalledWith(pendingInvitation.id);
  });

  it('keeps the invitation created but reports provider delivery failure explicitly', async () => {
    sendInviteEmailMock.mockResolvedValue({ sent: false, error: 'provider unavailable' });

    const response = await createOrgInvitation(postRequest(
      'http://localhost/api/settings/org/invites',
      { email: pendingInvitation.email, role: 'member' },
    ));
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.emailSent).toBe(false);
    expect(JSON.stringify(body)).not.toContain(pendingInvitation.token);
  });

  it('rejects acceptance by an authenticated account with a different email before membership mutation', async () => {
    authUserMock.mockReturnValue({ ...owner, id: 'unrelated-user', email: 'unrelated@example.test' });

    const response = await acceptTeamInvitation(
      postRequest('http://localhost/api/team/invite/opaque-bearer-token'),
      { params: Promise.resolve({ token: pendingInvitation.token }) },
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toContain('different email');
    expect(acceptInvitationMock).not.toHaveBeenCalled();
  });

  it('rejects expired and already-used bearer links without invoking acceptance', async () => {
    dbMock.orgInvitation.findUnique.mockResolvedValueOnce({
      ...pendingInvitation,
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expired = await acceptTeamInvitation(
      postRequest('http://localhost/api/team/invite/expired-token'),
      { params: Promise.resolve({ token: 'expired-token' }) },
    );
    expect(expired.status).toBe(410);

    dbMock.orgInvitation.findUnique.mockResolvedValueOnce({
      ...pendingInvitation,
      acceptedAt: new Date(),
    });
    const used = await acceptTeamInvitation(
      postRequest('http://localhost/api/team/invite/used-token'),
      { params: Promise.resolve({ token: 'used-token' }) },
    );
    expect(used.status).toBe(410);
    expect(acceptInvitationMock).not.toHaveBeenCalled();
  });

  it('maps expected acceptance conflicts to 4xx and leaves unexpected infrastructure failures as 500', async () => {
    authUserMock.mockReturnValue({ ...owner, id: 'invited-user', email: pendingInvitation.email });
    acceptInvitationMock.mockRejectedValueOnce(new Error('You already belong to an organization'));
    const conflict = await acceptTeamInvitation(
      postRequest('http://localhost/api/team/invite/opaque-bearer-token'),
      { params: Promise.resolve({ token: pendingInvitation.token }) },
    );
    expect(conflict.status).toBe(409);

    acceptInvitationMock.mockRejectedValueOnce(new Error('database connection lost'));
    const failure = await acceptTeamInvitation(
      postRequest('http://localhost/api/team/invite/opaque-bearer-token'),
      { params: Promise.resolve({ token: pendingInvitation.token }) },
    );
    expect(failure.status).toBe(500);
  });
});
