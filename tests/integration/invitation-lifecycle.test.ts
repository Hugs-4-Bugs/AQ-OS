// ═══════════════════════════════════════════════════════════════════
// Integration Tests: Invitation Acceptance Lifecycle (W1-D)
// Covers: invitation creation, hashed token generation/validation,
// expiry, revocation, seat reservation, duplicate-acceptance
// prevention (atomic claim), existing/new-account acceptance,
// workspace membership + role assignment, audit events, and the
// authenticated two-account flow.
//
// All externals are mocked: Prisma (in-memory fixture store),
// auth (getAuthUser/requireAuth/logAuthEvent spies) and the email
// service (sendInviteEmail logs only — real delivery is EXTERNAL
// and never invoked from tests). No real DB, no real emails.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';

// ── In-memory fixture store backing the mocked Prisma client ──────
interface InvitationRow {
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

function createStore() {
  return {
    orgs: new Map<string, { id: string; name: string; logo: string | null; ownerId: string }>(),
    users: new Map<string, { id: string; email: string; name: string | null; plan: string; orgId: string | null; role?: string }>(),
    members: [] as Array<{ id: string; orgId: string; userId: string; role: string; joinedAt: Date }>,
    invitations: new Map<string, InvitationRow>(),
    nextId: 1,
  };
}

const { mockDb } = vi.hoisted(() => {
  const fns = () => ({
    findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
    create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    updateMany: vi.fn(),
  });
  return {
    mockDb: {
      user: fns(),
      organization: fns(),
      orgMember: fns(),
      orgInvitation: fns(),
      lead: fns(),
      auditLog: { create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
      $transaction: vi.fn(),
    },
  };
});

const { authMocks } = vi.hoisted(() => ({
  authMocks: {
    getAuthUser: vi.fn(),
    requireAuth: vi.fn(),
    logAuthEvent: vi.fn().mockResolvedValue(undefined),
    getClientIp: vi.fn(() => '203.0.113.7'),
    getUserAgent: vi.fn(() => 'vitest-agent'),
  },
}));

const { authMwMocks } = vi.hoisted(() => ({
  authMwMocks: {
    withAuth: vi.fn(),
    withPermission: vi.fn(),
  },
}));

vi.mock('@/lib/db', () => ({ db: mockDb }));
vi.mock('@/lib/auth', () => authMocks);
vi.mock('@/lib/auth-middleware', () => authMwMocks);

import {
  createInvitation,
  acceptInvitation,
  revokeInvitation,
  sendInviteEmail,
  findInvitationByToken,
  generateInviteToken,
  hashInviteToken,
  InvitationError,
  isValidInviteEmail,
} from '@/lib/invite-lifecycle-service';
import { GET as listTeamInvites, POST as createTeamInvite } from '@/app/api/settings/team/invite/route';
import { POST as acceptViaSettings } from '@/app/api/settings/team/accept/route';
import { GET as getInviteByToken, POST as acceptByToken } from '@/app/api/team/invite/[token]/route';
import { GET as listTeam, POST as inviteViaTeam } from '@/app/api/team/route';
import { logAuthEvent } from '@/lib/auth';

// ── Fixture wiring ────────────────────────────────────────────────

const ORG_A = 'org_a';
const ORG_B = 'org_b';
const OWNER = { id: 'user_owner', email: 'owner@example.com', name: 'Org Owner', plan: 'elite', orgId: ORG_A, role: 'owner' };
const ADMIN = { id: 'user_admin', email: 'admin@example.com', name: 'Org Admin', plan: 'free', orgId: ORG_A, role: 'admin' };
const MEMBER = { id: 'user_member', email: 'member@example.com', name: 'Org Member', plan: 'free', orgId: ORG_A, role: 'member' };
const VIEWER = { id: 'user_viewer', email: 'viewer@example.com', name: 'Org Viewer', plan: 'free', orgId: ORG_A, role: 'viewer' };
const OUTSIDER = { id: 'user_outsider', email: 'outsider@other.com', name: 'Outsider', plan: 'pro', orgId: ORG_B, role: 'owner' };
const INVITEE_EXISTING = { id: 'user_invitee1', email: 'invitee@example.com', name: 'Invitee One', plan: 'free', orgId: null, role: 'user' };
const INVITEE_NEW = { id: 'user_new', email: 'newbie@example.com', name: 'New Account', plan: 'free', orgId: null, role: 'user' };
const WRONG_EMAIL_USER = { id: 'user_wrong', email: 'wrong@example.com', name: 'Wrong Email', plan: 'free', orgId: null, role: 'user' };

function seedDefaultOrg() {
  store.orgs.set(ORG_A, { id: ORG_A, name: 'Acme Org', logo: null, ownerId: OWNER.id });
  store.orgs.set(ORG_B, { id: ORG_B, name: 'Beta Org', logo: null, ownerId: OUTSIDER.id });
  store.members.push(
    { id: 'member_owner', orgId: ORG_A, userId: OWNER.id, role: 'owner', joinedAt: new Date() },
    { id: 'member_admin', orgId: ORG_A, userId: ADMIN.id, role: 'admin', joinedAt: new Date() },
    { id: 'member_viewer', orgId: ORG_A, userId: VIEWER.id, role: 'viewer', joinedAt: new Date() },
  );
}

let store: ReturnType<typeof createStore>;

function wireMockDb() {
  const userByEmail = (email: string) =>
    [...store.users.values()].find((u) => u.email.toLowerCase() === String(email).toLowerCase()) || null;

  mockDb.user.findUnique.mockImplementation(({ where }: any) => store.users.get(where.id) ?? null);
  mockDb.user.update.mockImplementation(({ where, data }: any) => {
    const u = store.users.get(where.id);
    if (!u) throw new Error('User not found');
    Object.assign(u, data);
    return { ...u };
  });

  mockDb.organization.findUnique.mockImplementation(({ where }: any) => store.orgs.get(where.id) ?? null);

  mockDb.orgMember.count.mockImplementation(({ where }: any) =>
    store.members.filter((m) => m.orgId === where.orgId).length
  );
  mockDb.orgMember.findFirst.mockImplementation(({ where }: any) => {
    if (where.user?.email) {
      const target = userByEmail(where.user.email);
      if (!target) return null;
      return store.members.find((m) => m.orgId === where.orgId && m.userId === target.id) ?? null;
    }
    if (where.userId) {
      return store.members.find((m) => m.orgId === where.orgId && m.userId === where.userId) ?? null;
    }
    return null;
  });
  mockDb.orgMember.create.mockImplementation(({ data }: any) => {
    const row = { id: `member_${store.nextId++}`, joinedAt: new Date(), ...data };
    store.members.push(row);
    return row;
  });
  mockDb.orgMember.findMany.mockImplementation(({ where }: any) =>
    store.members.filter((m) => m.orgId === where.orgId)
  );

  mockDb.orgInvitation.findUnique.mockImplementation(({ where }: any) => {
    if (where.id) return store.invitations.get(where.id) ?? null;
    return [...store.invitations.values()].find((inv) => inv.token === where.token) ?? null;
  });
  mockDb.orgInvitation.findFirst.mockImplementation(({ where }: any) =>
    [...store.invitations.values()].find(
      (inv) =>
        inv.orgId === where.orgId &&
        inv.email === where.email &&
        inv.acceptedAt === null &&
        inv.expiresAt > new Date()
    ) ?? null
  );
  mockDb.orgInvitation.count.mockImplementation(({ where }: any) =>
    [...store.invitations.values()].filter(
      (inv) =>
        inv.orgId === where.orgId &&
        inv.acceptedAt === null &&
        inv.expiresAt > new Date() &&
        (!where.id?.not || inv.id !== where.id.not)
    ).length
  );
  mockDb.orgInvitation.create.mockImplementation(({ data }: any) => {
    const row: InvitationRow = {
      id: `inv_${store.nextId++}`,
      acceptedAt: null,
      createdAt: new Date(),
      ...data,
    };
    store.invitations.set(row.id, row);
    return row;
  });
  mockDb.orgInvitation.update.mockImplementation(({ where, data }: any) => {
    const inv = store.invitations.get(where.id);
    if (!inv) throw new Error('Invitation not found');
    Object.assign(inv, data);
    return { ...inv };
  });
  mockDb.orgInvitation.updateMany.mockImplementation(({ where, data }: any) => {
    const inv = store.invitations.get(where.id);
    if (!inv) return { count: 0 };
    const now = where.acceptedAt === null; // claim guard present
    const unexpired = inv.expiresAt >= (where.expiresAt?.gte ?? new Date(0));
    if (inv.acceptedAt === null && now && unexpired) {
      Object.assign(inv, data);
      return { count: 1 };
    }
    return { count: 0 };
  });
  mockDb.orgInvitation.delete.mockImplementation(({ where }: any) => {
    store.invitations.delete(where.id);
    return {};
  });
  mockDb.orgInvitation.findMany.mockImplementation(({ where }: any) =>
    [...store.invitations.values()]
      .filter((inv) => (where.orgId ? inv.orgId === where.orgId : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  );

  mockDb.$transaction.mockImplementation(async (fn: any) => {
    if (typeof fn === 'function') {
      return fn({
        orgMember: { create: mockDb.orgMember.create },
        user: { update: mockDb.user.update },
      });
    }
    return fn;
  });
}

function seedInvitation(overrides: Partial<InvitationRow> = {}): InvitationRow {
  const row: InvitationRow = {
    id: `inv_seed_${store.nextId++}`,
    orgId: ORG_A,
    email: INVITEE_EXISTING.email,
    role: 'member',
    token: generateInviteToken(),
    invitedBy: OWNER.id,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    acceptedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
  store.invitations.set(row.id, row);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  store = createStore();
  [OWNER, ADMIN, MEMBER, VIEWER, OUTSIDER, INVITEE_EXISTING, INVITEE_NEW, WRONG_EMAIL_USER].forEach((u) =>
    store.users.set(u.id, { ...u })
  );
  seedDefaultOrg();
  wireMockDb();
  authMocks.logAuthEvent.mockResolvedValue(undefined);
});

// ── Token security (unit) ────────────────────────────────────────

describe('invite token security', () => {
  it('generates 256-bit crypto-random tokens (64 hex chars, unique)', () => {
    const a = generateInviteToken();
    const b = generateInviteToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it('hashes tokens with SHA-256 (stored form never equals the raw credential)', () => {
    const raw = generateInviteToken();
    expect(hashInviteToken(raw)).toBe(crypto.createHash('sha256').update(raw).digest('hex'));
    expect(hashInviteToken(raw)).not.toBe(raw);
    expect(hashInviteToken(raw)).toHaveLength(64);
  });

  it('validates invitation emails', () => {
    expect(isValidInviteEmail('a@b.co')).toBe(true);
    expect(isValidInviteEmail('not-an-email')).toBe(false);
    expect(isValidInviteEmail('missing@tld')).toBe(false);
  });
});

// ── Creation ──────────────────────────────────────────────────────

describe('createInvitation', () => {
  it('stores ONLY the SHA-256 hash and returns the raw token once', async () => {
    const invitation = await createInvitation({
      orgId: ORG_A,
      email: INVITEE_EXISTING.email,
      role: 'member',
      invitedBy: OWNER.id,
    });

    expect(invitation.token).toMatch(/^[0-9a-f]{64}$/);
    const stored = store.invitations.get(invitation.id)!;
    expect(stored.token).toBe(hashInviteToken(invitation.token!));
    expect(stored.token).not.toBe(invitation.token);
    expect(stored.email).toBe(INVITEE_EXISTING.email);
    expect(stored.role).toBe('member');
    expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('emits an invite_created audit event', async () => {
    await createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'admin', invitedBy: OWNER.id });
    expect(authMocks.logAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER.id, action: 'invite_created', resource: 'org_invitation' })
    );
  });

  it('rejects invalid roles (privilege escalation guard)', async () => {
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'owner' as never, invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'invalid_role', statusCode: 400 });
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'superadmin' as never, invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'invalid_role' });
  });

  it('rejects invalid emails', async () => {
    await expect(
      createInvitation({ orgId: ORG_A, email: 'nope', role: 'member', invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'invalid_email', statusCode: 400 });
  });

  it('allows owner and admin inviters but rejects member/viewer (existing role model)', async () => {
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: MEMBER.id })
    ).rejects.toMatchObject({ code: 'forbidden', statusCode: 403 });
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: VIEWER.id })
    ).rejects.toMatchObject({ code: 'forbidden', statusCode: 403 });
    // Admin CAN invite
    const byAdmin = await createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'viewer', invitedBy: ADMIN.id });
    expect(byAdmin.role).toBe('viewer');
  });

  it('rejects a second invitation to an email with a pending invite (409)', async () => {
    await createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: OWNER.id });
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'duplicate', statusCode: 409 });
  });

  it('rejects invitations to existing org members (409)', async () => {
    await expect(
      createInvitation({ orgId: ORG_A, email: ADMIN.email, role: 'member', invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'already_member', statusCode: 409 });
  });

  it('reserves seats: blocks invitations beyond the org owner team_members limit (429)', async () => {
    // Org owner plan 'pro' → team_members limit 3.
    // Existing members: owner + admin + viewer = 3 → all seats used.
    store.users.get(OWNER.id)!.plan = 'pro';
    await expect(
      createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'seat_limit', statusCode: 429 });

    // Elite (unlimited... actually 10) — owner on elite with free seats works.
    store.users.get(OWNER.id)!.plan = 'elite';
    const ok = await createInvitation({ orgId: ORG_A, email: INVITEE_EXISTING.email, role: 'member', invitedBy: OWNER.id });
    expect(ok.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('counts PENDING invitations as reserved seats', async () => {
    // Downgrade to 'starter' (limit 1): 3 members already exceed — but use
    // a fresh org to test pending-reservation arithmetic precisely.
    const smallOrg = { id: 'org_small', name: 'Small Org', logo: null, ownerId: OWNER.id };
    store.orgs.set(smallOrg.id, smallOrg);
    store.members = [
      { id: 'm_solo', orgId: smallOrg.id, userId: OWNER.id, role: 'owner', joinedAt: new Date() },
    ];
    store.users.get(OWNER.id)!.plan = 'pro'; // limit 3
    // 1 member + 1 pending = 2 reserved → a second invite still fits
    seedInvitation({ orgId: smallOrg.id, email: 'first@example.com' });
    await createInvitation({ orgId: smallOrg.id, email: 'second@example.com', role: 'viewer', invitedBy: OWNER.id });
    // 1 member + 2 pending = 3 reserved → the third invite exceeds the limit
    await expect(
      createInvitation({ orgId: smallOrg.id, email: 'third@example.com', role: 'viewer', invitedBy: OWNER.id })
    ).rejects.toMatchObject({ code: 'seat_limit', statusCode: 429 });
  });
});

// ── Email sending / resend rotation ────────────────────────────────

describe('sendInviteEmail (mocked — real delivery is EXTERNAL)', () => {
  it('uses the provided raw token without rotating it', async () => {
    const inv = seedInvitation();
    const result = await sendInviteEmail(inv.id, { rawToken: inv.token });
    expect(result.sent).toBe(true);
    expect(result.magicLink).toContain(inv.token);
    expect(store.invitations.get(inv.id)!.token).toBe(inv.token); // unchanged
  });

  it('ROTATES the token when no raw token is available (resend) — old link dies', async () => {
    const inv = seedInvitation();
    const oldToken = inv.token;
    const result = await sendInviteEmail(inv.id);
    const newStored = store.invitations.get(inv.id)!.token;
    expect(newStored).not.toBe(oldToken);
    expect(newStored).not.toBe(result.magicLink.split('=').pop()); // stored = hash
    expect(newStored).toBe(hashInviteToken(result.magicLink.split('token=')[1]));
    expect(authMocks.logAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'invite_resent' })
    );
  });

  it('refuses to send accepted or expired invitations', async () => {
    const accepted = seedInvitation({ acceptedAt: new Date() });
    await expect(sendInviteEmail(accepted.id)).rejects.toMatchObject({ code: 'already_accepted', statusCode: 409 });
    const expired = seedInvitation({ expiresAt: new Date(Date.now() - 1000) });
    await expect(sendInviteEmail(expired.id)).rejects.toMatchObject({ code: 'expired', statusCode: 410 });
  });
});

// ── Token validation / public lookup ──────────────────────────────

describe('findInvitationByToken', () => {
  it('resolves by hash', async () => {
    const inv = seedInvitation();
    store.invitations.get(inv.id)!.token = hashInviteToken(inv.token);
    expect((await findInvitationByToken(inv.token))?.id).toBe(inv.id);
  });

  it('still resolves LEGACY rows that stored the raw token (backward compatible)', async () => {
    const inv = seedInvitation(); // raw token stored, as in legacy rows
    expect((await findInvitationByToken(inv.token))?.id).toBe(inv.id);
  });

  it('returns null for unknown or empty tokens', async () => {
    expect(await findInvitationByToken('deadbeef')).toBeNull();
    expect(await findInvitationByToken('')).toBeNull();
  });
});

// ── Acceptance (service) ─────────────────────────────────────────

describe('acceptInvitation (service)', () => {
  it('happy path: existing account with matching email joins with the assigned role', async () => {
    store.users.get(OWNER.id)!.plan = 'elite'; // plenty of seats
    const inv = seedInvitation({ role: 'admin', token: hashInviteToken('raw-token-x') });

    const result = await acceptInvitation('raw-token-x', INVITEE_EXISTING.id);

    expect(result.role).toBe('admin');
    expect(result.organization.id).toBe(ORG_A);
    expect(result.invitation.status).toBe('accepted');
    expect(result.invitation.token).toBeNull(); // credential never echoed back
    // Membership created with the invitation's role…
    const membership = store.members.find((m) => m.userId === INVITEE_EXISTING.id);
    expect(membership).toMatchObject({ orgId: ORG_A, role: 'admin' });
    // …and the user's orgId updated
    expect(store.users.get(INVITEE_EXISTING.id)!.orgId).toBe(ORG_A);
    // Invitation claimed
    expect(store.invitations.get(inv.id)!.acceptedAt).not.toBeNull();
  });

  it('new-account acceptance: an account created after the invite with the matching email can accept', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    const inv = seedInvitation({ email: INVITEE_NEW.email, token: hashInviteToken('raw-new-1') });
    const result = await acceptInvitation('raw-new-1', INVITEE_NEW.id);
    expect(result.role).toBe(inv.role);
    expect(store.users.get(INVITEE_NEW.id)!.orgId).toBe(ORG_A);
  });

  it('rejects an account whose email does NOT match the invitation (403)', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('raw-mismatch') });
    await expect(acceptInvitation('raw-mismatch', WRONG_EMAIL_USER.id)).rejects.toMatchObject({
      code: 'email_mismatch',
      statusCode: 403,
    });
    // No membership created
    expect(store.members.find((m) => m.userId === WRONG_EMAIL_USER.id)).toBeUndefined();
  });

  it('rejects expired invitations (410) and unknown tokens (404)', async () => {
    seedInvitation({ token: hashInviteToken('raw-exp'), expiresAt: new Date(Date.now() - 1000) });
    await expect(acceptInvitation('raw-exp', INVITEE_EXISTING.id)).rejects.toMatchObject({ code: 'expired', statusCode: 410 });
    await expect(acceptInvitation('does-not-exist', INVITEE_EXISTING.id)).rejects.toMatchObject({ code: 'invalid_token', statusCode: 404 });
  });

  it('rejects already-accepted invitations (409) without creating a second membership', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('raw-dup'), acceptedAt: new Date() });
    const before = store.members.length;
    await expect(acceptInvitation('raw-dup', INVITEE_EXISTING.id)).rejects.toMatchObject({ code: 'already_accepted', statusCode: 409 });
    expect(store.members.length).toBe(before);
  });

  it('rejects a user who is already a member of the org (409)', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ email: ADMIN.email, token: hashInviteToken('raw-already') });
    await expect(acceptInvitation('raw-already', ADMIN.id)).rejects.toMatchObject({ code: 'already_member', statusCode: 409 });
  });

  it('enforces the seat limit at acceptance (429)', async () => {
    // Org owner on 'free' plan → team_members limit 1; 1 member exists.
    store.users.get(OWNER.id)!.plan = 'free';
    seedInvitation({ email: INVITEE_EXISTING.email, token: hashInviteToken('raw-seat') });
    await expect(acceptInvitation('raw-seat', INVITEE_EXISTING.id)).rejects.toMatchObject({ code: 'seat_limit', statusCode: 429 });
    expect(store.members.find((m) => m.userId === INVITEE_EXISTING.id)).toBeUndefined();
  });

  it('emits an invite_accepted audit event', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('raw-audit') });
    await acceptInvitation('raw-audit', INVITEE_EXISTING.id, { ipAddress: '10.0.0.9', userAgent: 'ua-x' });
    expect(authMocks.logAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: INVITEE_EXISTING.id,
        action: 'invite_accepted',
        resource: 'org_invitation',
        ipAddress: '10.0.0.9',
        userAgent: 'ua-x',
      })
    );
  });

  it('CONCURRENT acceptance: two parallel accepts of the same token → exactly ONE membership', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('raw-race') });

    const results = await Promise.allSettled([
      acceptInvitation('raw-race', INVITEE_EXISTING.id),
      acceptInvitation('raw-race', INVITEE_EXISTING.id),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'already_accepted' });

    // Exactly one membership + one orgId assignment
    expect(store.members.filter((m) => m.userId === INVITEE_EXISTING.id)).toHaveLength(1);
    expect(mockDb.orgMember.create).toHaveBeenCalledTimes(1);
  });

  it('accepts LEGACY invitations stored with raw tokens (backward compatible)', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    const inv = seedInvitation(); // raw token in store (legacy shape)
    const result = await acceptInvitation(inv.token, INVITEE_EXISTING.id);
    expect(result.role).toBe(inv.role);
  });
});

// ── Revocation ────────────────────────────────────────────────────

describe('revokeInvitation', () => {
  it('allows the org owner to revoke a pending invitation and audits it', async () => {
    const inv = seedInvitation();
    await revokeInvitation(inv.id, OWNER.id, { ipAddress: '1.2.3.4' });
    expect(store.invitations.has(inv.id)).toBe(false);
    expect(authMocks.logAuthEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER.id, action: 'invite_revoked', resource: 'org_invitation', resourceId: inv.id })
    );
  });

  it('rejects revocation by non-admin members (403) and of accepted invitations (409)', async () => {
    const pending = seedInvitation();
    await expect(revokeInvitation(pending.id, MEMBER.id)).rejects.toMatchObject({ code: 'forbidden', statusCode: 403 });
    const accepted = seedInvitation({ acceptedAt: new Date() });
    await expect(revokeInvitation(accepted.id, OWNER.id)).rejects.toMatchObject({ code: 'already_accepted', statusCode: 409 });
  });
});

// ── Routes ───────────────────────────────────────────────────────

function jsonRequest(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as any;
}

describe('POST /api/settings/team/invite (route)', () => {
  it('rejects non-members of the target org (cross-workspace denial)', async () => {
    authMocks.getAuthUser.mockResolvedValue(OUTSIDER);
    const res = await createTeamInvite(
      jsonRequest('http://localhost/api/settings/team/invite', 'POST', {
        email: INVITEE_EXISTING.email, role: 'member', orgId: ORG_A,
      })
    );
    expect(res.status).toBe(403);
  });

  it('rejects plain members and viewers (existing owner/admin rule)', async () => {
    authMocks.getAuthUser.mockResolvedValue(MEMBER);
    const res = await createTeamInvite(
      jsonRequest('http://localhost/api/settings/team/invite', 'POST', {
        email: INVITEE_EXISTING.email, role: 'member', orgId: ORG_A,
      })
    );
    expect(res.status).toBe(403);
  });

  it("rejects the 'owner' role (whitelist: admin/member/viewer)", async () => {
    authMocks.getAuthUser.mockResolvedValue(OWNER);
    const res = await createTeamInvite(
      jsonRequest('http://localhost/api/settings/team/invite', 'POST', {
        email: INVITEE_EXISTING.email, role: 'owner', orgId: ORG_A,
      })
    );
    expect(res.status).toBe(400);
  });

  it('creates via the service: 201, one-time raw token, hash stored', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    authMocks.getAuthUser.mockResolvedValue(OWNER);
    const res = await createTeamInvite(
      jsonRequest('http://localhost/api/settings/team/invite', 'POST', {
        email: INVITEE_EXISTING.email, role: 'member', orgId: ORG_A,
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.invitation.token).toMatch(/^[0-9a-f]{64}$/);
    const stored = store.invitations.get(body.invitation.id)!;
    expect(stored.token).toBe(hashInviteToken(body.invitation.token));
  });
});

describe('GET /api/settings/team/invite (route)', () => {
  it('is owner/admin-only and NEVER returns stored tokens', async () => {
    seedInvitation();
    authMocks.getAuthUser.mockResolvedValue(VIEWER);
    const denied = await listTeamInvites(jsonRequest('http://localhost/api/settings/team/invite', 'GET'));
    expect(denied.status).toBe(403);

    authMocks.getAuthUser.mockResolvedValue(ADMIN);
    const ok = await listTeamInvites(jsonRequest('http://localhost/api/settings/team/invite', 'GET'));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.invitations.length).toBeGreaterThan(0);
    for (const inv of body.invitations) expect(inv.token).toBeNull();
  });
});

describe('GET/POST /api/team/invite/[token] (route)', () => {
  it('public GET resolves by token hash and returns org + inviter, no token', async () => {
    const inv = seedInvitation({ token: hashInviteToken('pub-raw-1') });
    const res = await getInviteByToken(jsonRequest(`http://localhost/api/team/invite/pub-raw-1`, 'GET'), {
      params: Promise.resolve({ token: 'pub-raw-1' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.invitation.id).toBe(inv.id);
    expect(body.invitation.organization.name).toBe('Acme Org');
    expect(body.invitation.inviter.email).toBe(OWNER.email);
    expect(body.invitation.token).toBeUndefined();
  });

  it('public GET: unknown token → 404, expired → 410', async () => {
    const missing = await getInviteByToken(jsonRequest(`http://localhost/api/team/invite/nope`, 'GET'), {
      params: Promise.resolve({ token: 'nope' }),
    });
    expect(missing.status).toBe(404);
    seedInvitation({ token: hashInviteToken('pub-raw-2'), expiresAt: new Date(Date.now() - 1000) });
    const expired = await getInviteByToken(jsonRequest(`http://localhost/api/team/invite/pub-raw-2`, 'GET'), {
      params: Promise.resolve({ token: 'pub-raw-2' }),
    });
    expect(expired.status).toBe(410);
  });

  it('authenticated POST accepts and returns org + assigned role', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('acc-raw-1'), role: 'viewer' });
    authMwMocks.withAuth.mockImplementation(async (_req: unknown, handler: (u: unknown) => Promise<Response>) =>
      handler(INVITEE_EXISTING)
    );
    const res = await acceptByToken(jsonRequest(`http://localhost/api/team/invite/acc-raw-1`, 'POST'), {
      params: Promise.resolve({ token: 'acc-raw-1' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orgId).toBe(ORG_A);
    expect(body.role).toBe('viewer');
  });

  it('authenticated POST: wrong email → 403, expired → 410', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('acc-raw-2') });
    authMwMocks.withAuth.mockImplementation(async (_req: unknown, handler: (u: unknown) => Promise<Response>) =>
      handler(WRONG_EMAIL_USER)
    );
    const wrong = await acceptByToken(jsonRequest(`http://localhost/api/team/invite/acc-raw-2`, 'POST'), {
      params: Promise.resolve({ token: 'acc-raw-2' }),
    });
    expect(wrong.status).toBe(403);

    seedInvitation({ token: hashInviteToken('acc-raw-3'), expiresAt: new Date(Date.now() - 1000) });
    authMwMocks.withAuth.mockImplementation(async (_req: unknown, handler: (u: unknown) => Promise<Response>) =>
      handler(INVITEE_EXISTING)
    );
    const expired = await acceptByToken(jsonRequest(`http://localhost/api/team/invite/acc-raw-3`, 'POST'), {
      params: Promise.resolve({ token: 'acc-raw-3' }),
    });
    expect(expired.status).toBe(410);
  });
});

describe('POST /api/settings/team/accept (route)', () => {
  it('accepts via the shared service and keeps the success shape', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    seedInvitation({ token: hashInviteToken('set-acc-1'), role: 'member' });
    authMocks.requireAuth.mockResolvedValue(INVITEE_EXISTING);

    const res = await acceptViaSettings(
      jsonRequest('http://localhost/api/settings/team/accept', 'POST', { token: 'set-acc-1' })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.organization.id).toBe(ORG_A);
    expect(body.role).toBe('member');
  });

  it('maps service errors to HTTP statuses (seat limit → 429)', async () => {
    store.users.get(OWNER.id)!.plan = 'free'; // 1-seat org, already full
    seedInvitation({ token: hashInviteToken('set-acc-2') });
    authMocks.requireAuth.mockResolvedValue(INVITEE_EXISTING);
    const res = await acceptViaSettings(
      jsonRequest('http://localhost/api/settings/team/accept', 'POST', { token: 'set-acc-2' })
    );
    expect(res.status).toBe(429);
  });
});

describe('GET/POST /api/team (route)', () => {
  it('GET never exposes stored tokens', async () => {
    seedInvitation();
    authMwMocks.withAuth.mockImplementation(async (_req: unknown, handler: (u: unknown) => Promise<Response>) =>
      handler(OWNER)
    );
    const res = await listTeam(jsonRequest('http://localhost/api/team', 'GET'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.invitations.length).toBeGreaterThan(0);
    for (const inv of body.invitations) expect(inv.token).toBeNull();
  });

  it('POST invites through the service (role whitelist enforced)', async () => {
    store.users.get(OWNER.id)!.plan = 'elite';
    authMwMocks.withPermission.mockImplementation(
      async (_req: unknown, _perm: string, handler: (u: unknown) => Promise<Response>) => handler(OWNER)
    );
    const bad = await inviteViaTeam(
      jsonRequest('http://localhost/api/team', 'POST', { email: INVITEE_EXISTING.email, role: 'owner' })
    );
    expect(bad.status).toBe(400);

    const ok = await inviteViaTeam(
      jsonRequest('http://localhost/api/team', 'POST', { email: INVITEE_EXISTING.email, role: 'member' })
    );
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body.invitation.token).toMatch(/^[0-9a-f]{64}$/);
  });
});

// Silence unused-import lint for InvitationError (used via rejects matchers)
void InvitationError;
void logAuthEvent;
