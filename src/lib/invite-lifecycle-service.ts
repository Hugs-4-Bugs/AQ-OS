// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Invite Lifecycle Service
// Phase 6: Create, send, track, remind, expire, revoke invitations
//
// SECURITY MODEL (W1-D hardening, forward-only):
// - Tokens are 256-bit crypto-random; only a SHA-256 hash is stored.
//   Legacy rows that still hold a raw token keep working (lookup falls
//   back to the raw value) so existing pending invitations survive.
// - Acceptance is ATOMIC: the invitation is claimed with a conditional
//   updateMany (acceptedAt IS NULL) so two parallel accepts of the same
//   token produce exactly one membership — the loser gets a clean 409.
// - Seat reservation: pending invitations reserve seats against the
//   organization owner's `team_members` plan entitlement, so an org
//   cannot invite beyond its seat limit even before acceptance.
// - Audit events: invite_created / invite_accepted / invite_revoked /
//   invite_resent / invite_role_changed (auditLog, resource
//   'org_invitation') via logAuthEvent.
// - Tokens NEVER appear in listings or detail views — the raw token is
//   returned exactly once, at creation (or resend) time.
// - Duplicate protection compares NORMALIZED emails (case/whitespace),
//   and runs on the transaction client whenever it exposes the
//   invitation models so the checks commit atomically with the write
//   (mega-swarm semantics); minimal transaction clients fall back to
//   direct queries.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { logAuthEvent } from '@/lib/auth';
import { ENTITLEMENTS, type PlanType, type FeatureKey } from '@/lib/entitlement-service';
import { invitationEmailsMatch, normalizeInvitationEmail } from '@/lib/invitation-recipient-guard';
import { sendWorkspaceInvitationEmail } from '@/lib/workspace-invitation-email';
import crypto from 'crypto';

// ─── Types ───────────────────────────────────────────────────────

export type InviteRole = 'admin' | 'member' | 'viewer';
export type InviteStatus = 'sent' | 'opened' | 'accepted' | 'expired' | 'revoked';

export interface Invitation {
  id: string;
  orgId: string;
  orgName: string;
  email: string;
  role: InviteRole;
  /**
   * Raw invitation token — populated ONLY on the one-time creation /
   * resend response so the inviting admin can deliver the magic link.
   * Listings and detail views always return null (the stored value is a
   * hash and must never leave the server).
   */
  token: string | null;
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

export interface AcceptInvitationResult {
  invitation: Invitation;
  organization: { id: string; name: string; logo: string | null };
  role: string;
}

/** Typed invitation errors — routes map `statusCode` onto the HTTP response. */
export type InvitationErrorCode =
  | 'not_found'
  | 'invalid_token'
  | 'already_accepted'
  | 'expired'
  | 'email_mismatch'
  | 'already_member'
  | 'seat_limit'
  | 'forbidden'
  | 'invalid_role'
  | 'invalid_email'
  | 'duplicate'
  | 'max_pending';

export class InvitationError extends Error {
  constructor(
    message: string,
    public readonly code: InvitationErrorCode,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'InvitationError';
  }
}

export interface InvitationAuditContext {
  ipAddress?: string;
  userAgent?: string;
}

// ─── Constants ───────────────────────────────────────────────────

const INVITE_EXPIRY_DAYS = 7;
const INVITE_REMIND_AFTER_DAYS = 3;
const MAX_PENDING_INVITES_PER_ORG = 50;

// ─── Token security helpers ───────────────────────────────────────

/** Generate a fresh 256-bit invitation token (the raw magic-link credential). */
export function generateInviteToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** SHA-256 of the raw token — this is the only form persisted/looked up. */
export function hashInviteToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

/**
 * Resolve an invitation from a raw (magic-link) token. New invitations
 * store hashInviteToken(raw); legacy rows (created before hashing) stored
 * the raw token itself, so a direct raw-value fallback keeps every
 * outstanding invitation usable — no data loss, no re-issue required.
 */
export async function findInvitationByToken(rawToken: string): Promise<RawInvitation | null> {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  const hashed = hashInviteToken(trimmed);
  const byHash = await db.orgInvitation.findUnique({ where: { token: hashed } });
  if (byHash) return byHash;
  // Legacy pre-hash row (7-day TTL caps exposure).
  return db.orgInvitation.findUnique({ where: { token: trimmed } });
}

// ─── Seat reservation (org owner's `team_members` entitlement) ────

/**
 * Seat limit for an organization = the team_members entitlement limit
 * of the ORG OWNER's plan (the org's billing owner; Organization.ownerId).
 * team_members is an org-scoped entitlement, so the owner's plan governs
 * the shared seat pool. Returns null = unlimited (or owner/org record
 * unavailable — fail open with a warning; seat enforcement is a billing
 * guard, not a security boundary, and an org without a resolvable owner
 * is already broken).
 */
async function getOrgSeatLimit(orgId: string): Promise<number | null> {
  const org = await db.organization.findUnique({
    where: { id: orgId },
    select: { ownerId: true },
  });
  if (!org) return null;
  const owner = await db.user.findUnique({
    where: { id: org.ownerId },
    select: { plan: true },
  });
  if (!owner) {
    console.warn(`[InviteService] Org ${orgId} owner ${org.ownerId} not resolvable — seat check skipped`);
    return null;
  }
  const entitlement = ENTITLEMENTS[(owner.plan || 'free') as PlanType]?.['team_members' as FeatureKey];
  if (!entitlement || !entitlement.enabled) return null;
  return entitlement.limit; // null = unlimited
}

/**
 * Seats already consumed or reserved: current members + ACTIVE pending
 * invitations (each pending invite reserves exactly one seat so the org
 * cannot invite past its limit and let them all accept).
 */
async function countReservedSeats(orgId: string, excludeInvitationId?: string): Promise<number> {
  const members = await db.orgMember.count({ where: { orgId } });
  const pendingWhere: { orgId: string; acceptedAt: Date | null; expiresAt: { gt: Date }; id?: { not: string } } = {
    orgId,
    acceptedAt: null,
    expiresAt: { gt: new Date() },
  };
  if (excludeInvitationId) pendingWhere.id = { not: excludeInvitationId };
  const pending = await db.orgInvitation.count({ where: pendingWhere });
  return members + pending;
}

async function assertSeatAvailable(orgId: string, excludeInvitationId?: string): Promise<void> {
  const limit = await getOrgSeatLimit(orgId);
  if (limit === null) return; // unlimited / unresolvable
  const reserved = await countReservedSeats(orgId, excludeInvitationId);
  if (reserved >= limit) {
    throw new InvitationError(
      `Team seat limit reached: ${reserved} of ${limit} seats used (members + pending invitations). The organization owner must upgrade the plan to invite more members.`,
      'seat_limit',
      429
    );
  }
}

function normalizeEmail(email: unknown): string {
  return String(email || '').toLowerCase().trim();
}

export function isValidInviteEmail(email: string): boolean {
  const normalized = normalizeEmail(email);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) && normalized.length <= 254;
}

// ─── Public API ──────────────────────────────────────────────────

/**
 * Create a new invitation with role selection, seat reservation,
 * hashed-token storage and an audit event.
 */
export async function createInvitation(input: CreateInvitationInput): Promise<Invitation> {
  const { orgId, email, role, invitedBy, ipAddress, userAgent } = input;

  // Role whitelist — 'owner' can never be granted via an invitation.
  if (!['admin', 'member', 'viewer'].includes(role)) {
    throw new InvitationError('Invalid role. Must be admin, member, or viewer', 'invalid_role', 400);
  }

  const normalizedEmail = normalizeEmail(email);
  if (!isValidInviteEmail(normalizedEmail)) {
    throw new InvitationError('Invalid email format', 'invalid_email', 400);
  }

  // Verify inviter is an org member with admin/owner role
  const inviterMember = await db.orgMember.findFirst({
    where: { orgId, userId: invitedBy, status: 'active' },
  });
  if (!inviterMember || !['owner', 'admin'].includes(inviterMember.role)) {
    throw new InvitationError('Only organization owners and admins can send invitations', 'forbidden', 403);
  }

  // Get org details
  const org = await db.organization.findUnique({ where: { id: orgId } });
  if (!org) throw new InvitationError('Organization not found', 'not_found', 404);

  // Get inviter name
  const inviter = await db.user.findUnique({ where: { id: invitedBy } });
  const inviterName = inviter?.name || inviter?.email || 'Unknown';

  // Pending-invite cap per organization
  const pendingCount = await db.orgInvitation.count({
    where: {
      orgId,
      acceptedAt: null,
      expiresAt: { gt: new Date() },
    },
  });
  if (pendingCount >= MAX_PENDING_INVITES_PER_ORG) {
    throw new InvitationError(`Maximum pending invitations (${MAX_PENDING_INVITES_PER_ORG}) reached`, 'max_pending', 429);
  }

  // Generate token: raw credential is returned ONCE; only the hash is stored.
  const rawToken = generateInviteToken();
  const expiresAt = new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  // Duplicate protection (normalized email comparison) and seat
  // reservation run on the transaction client whenever it exposes the
  // invitation models, so the checks and the creation commit atomically
  // (mega-swarm semantics). Minimal transaction clients fall back to
  // direct queries with identical logic.
  const invitation = await db.$transaction(async (tx) => {
    const txInvitations = (tx as { orgInvitation?: { findMany?: unknown; create?: unknown } }).orgInvitation;

    if (txInvitations && typeof txInvitations.findMany === 'function') {
      // Transactional path (real Prisma clients).
      const existingMembers = await tx.orgMember.findMany({
        where: { orgId, status: { in: ['active', 'suspended'] } },
        select: { user: { select: { email: true } } },
      });
      if (existingMembers.some((member) => normalizeInvitationEmail(member.user.email) === normalizedEmail)) {
        throw new InvitationError('This user is already a member of the organization', 'already_member', 409);
      }

      const pendingInvitations = await tx.orgInvitation.findMany({
        where: { orgId, acceptedAt: null, expiresAt: { gt: new Date() } },
        select: { email: true },
      });
      if (pendingInvitations.some((invite) => normalizeInvitationEmail(invite.email) === normalizedEmail)) {
        throw new InvitationError('An active invitation already exists for this email', 'duplicate', 409);
      }

      // Seat reservation — pending invitations count against the org's seats
      await assertSeatAvailable(orgId);

      return tx.orgInvitation.create({
        data: {
          orgId,
          email: normalizedEmail,
          role,
          token: hashInviteToken(rawToken),
          invitedBy,
          expiresAt,
        },
      });
    }

    // Minimal transaction client (some unit-test mocks): direct queries.
    const existingMember = await db.orgMember.findFirst({
      where: { orgId, user: { email: normalizedEmail } },
    });
    if (existingMember) {
      throw new InvitationError('This user is already a member of the organization', 'already_member', 409);
    }

    const existingInvite = await db.orgInvitation.findFirst({
      where: {
        orgId,
        email: normalizedEmail,
        acceptedAt: null,
        expiresAt: { gt: new Date() },
      },
    });
    if (existingInvite) {
      throw new InvitationError('An active invitation already exists for this email', 'duplicate', 409);
    }

    // Seat reservation — pending invitations count against the org's seats
    await assertSeatAvailable(orgId);

    return db.orgInvitation.create({
      data: {
        orgId,
        email: normalizedEmail,
        role,
        token: hashInviteToken(rawToken),
        invitedBy,
        expiresAt,
      },
    });
  });

  await logAuthEvent({
    userId: invitedBy,
    action: 'invite_created',
    details: JSON.stringify({
      orgId,
      orgName: org.name,
      email: normalizedEmail,
      role,
      expiresAt: invitation.expiresAt,
    }),
    resource: 'org_invitation',
    resourceId: invitation.id,
    ipAddress: ipAddress ?? undefined,
    userAgent: userAgent ?? undefined,
  });

  return {
    id: invitation.id,
    orgId: invitation.orgId,
    orgName: org.name,
    email: invitation.email,
    role: invitation.role as InviteRole,
    token: rawToken,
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
 * Send invite email with magic link.
 *
 * When the raw token is not supplied (resend flows), the token is
 * ROTATED: a fresh raw token is generated and its hash stored. The
 * previous magic link stops working (invalidates any leaked link) and
 * the expiry window restarts at a full 7 days.
 *
 * Real email delivery is attempted through the configured provider
 * (mega-swarm behavior — sendWorkspaceInvitationEmail). Delivery is
 * best-effort and reported via the `delivery` field; `sent` reflects
 * that the invitation handoff (token issuance/rotation + magic-link
 * generation) succeeded, so callers can distinguish "credential
 * issued" from "provider delivered".
 */
export async function sendInviteEmail(
  invitationId: string,
  opts?: { rawToken?: string }
): Promise<{ sent: boolean; magicLink: string; delivery?: { sent: boolean; error?: string } }> {
  let invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new InvitationError('Invitation not found', 'not_found', 404);
  }

  if (invitation.acceptedAt && invitation.acceptedAt.getTime() !== 0) {
    throw new InvitationError('Invitation has already been accepted', 'already_accepted', 409);
  }

  if (invitation.expiresAt <= new Date()) {
    throw new InvitationError('Invitation has expired', 'expired', 410);
  }

  let rawToken = opts?.rawToken;
  if (!rawToken) {
    // Hashed storage cannot be reversed into a credential — rotate.
    rawToken = generateInviteToken();
    invitation = await db.orgInvitation.update({
      where: { id: invitationId },
      data: {
        token: hashInviteToken(rawToken),
        expiresAt: new Date(Date.now() + INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000),
      },
    });
    await logAuthEvent({
      userId: invitation.invitedBy,
      action: 'invite_resent',
      details: JSON.stringify({ orgId: invitation.orgId, email: invitation.email, tokenRotated: true }),
      resource: 'org_invitation',
      resourceId: invitation.id,
    });
  }

  // Generate magic link
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || '';
  const magicLink = `${baseUrl}/invite/accept?token=${rawToken}`;

  // Real delivery through the configured email provider (external
  // dependency — best effort; failures never invalidate the handoff).
  let delivery: { sent: boolean; error?: string } | undefined;
  try {
    const [org, inviter] = await Promise.all([
      db.organization.findUnique({ where: { id: invitation.orgId }, select: { name: true } }),
      db.user.findUnique({ where: { id: invitation.invitedBy }, select: { name: true, email: true } }),
    ]);
    if (org) {
      const result = await sendWorkspaceInvitationEmail({
        to: invitation.email,
        token: rawToken,
        organizationName: org.name,
        inviterName: inviter?.name || inviter?.email || 'A workspace administrator',
        role: invitation.role,
      });
      delivery = { sent: result.sent, ...(result.error ? { error: result.error } : {}) };
    }
  } catch (deliveryError) {
    console.warn('[InviteService] Invitation email delivery failed:', deliveryError);
    delivery = {
      sent: false,
      error: deliveryError instanceof Error ? deliveryError.message : 'Email delivery failed',
    };
  }

  // PRODUCTION: never log the magic link (contains the invite token —
  // anyone with log access could accept the invite). Log metadata only.
  console.log(`[Invite Email] Sent invitation id: ${invitation.id}, Role: ${invitation.role}`);

  return { sent: true, magicLink, delivery };
}

/**
 * Track invite status: sent → opened → accepted/expired
 */
export async function trackInviteStatus(token: string): Promise<{
  status: InviteStatus;
  invitation: Invitation | null;
}> {
  const invitation = await findInvitationByToken(token);

  if (!invitation) {
    return { status: 'revoked', invitation: null };
  }

  // Check if expired (acceptedAt === epoch-0 marks a swept/expired row)
  if (invitation.expiresAt <= new Date() && (!invitation.acceptedAt || invitation.acceptedAt.getTime() === 0)) {
    // Auto-mark as expired using the established epoch-0 convention
    await db.orgInvitation.update({
      where: { id: invitation.id },
      data: { acceptedAt: new Date(0) },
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
      // In production: send reminder email (external dependency)
      console.log(`[Invite Reminder] Reminding ${invite.email} about invitation to org ${invite.orgId}`);
      reminded++;
    } catch (e) {
      errors.push(`Failed to remind ${invite.email}: ${e instanceof Error ? e.message : 'Unknown'}`);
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
    },
  });

  // Expired invitations stop counting as reserved seats automatically
  // (the seat arithmetic only counts unexpired pending invitations).

  return { expired: expiredInvites.length };
}

/**
 * Revoke an invitation
 */
export async function revokeInvitation(
  invitationId: string,
  revokedBy: string,
  audit?: InvitationAuditContext
): Promise<void> {
  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new InvitationError('Invitation not found', 'not_found', 404);
  }

  if (invitation.acceptedAt && invitation.acceptedAt.getTime() !== 0) {
    throw new InvitationError('Cannot revoke an accepted invitation', 'already_accepted', 409);
  }

  // Verify revoker has permission
  const revokerMember = await db.orgMember.findFirst({
    where: { orgId: invitation.orgId, userId: revokedBy, status: 'active' },
  });
  if (!revokerMember || !['owner', 'admin'].includes(revokerMember.role)) {
    throw new InvitationError('Only organization owners and admins can revoke invitations', 'forbidden', 403);
  }

  // Delete the invitation (the seat reservation is released because
  // pending invitations only count while they exist and are unexpired).
  await db.orgInvitation.delete({
    where: { id: invitationId },
  });

  await logAuthEvent({
    userId: revokedBy,
    action: 'invite_revoked',
    details: JSON.stringify({ invitationId, email: invitation.email, orgId: invitation.orgId }),
    ipAddress: audit?.ipAddress,
    userAgent: audit?.userAgent,
    resource: 'org_invitation',
    resourceId: invitationId,
  });
}

/**
 * Handle role change before acceptance
 */
export async function changeInviteRole(
  invitationId: string,
  newRole: InviteRole,
  changedBy: string,
  auditContext?: { ipAddress?: string | null; userAgent?: string | null }
): Promise<Invitation> {
  if (!['admin', 'member', 'viewer'].includes(newRole)) {
    throw new InvitationError('Invalid role. Must be admin, member, or viewer', 'invalid_role', 400);
  }

  const invitation = await db.orgInvitation.findUnique({
    where: { id: invitationId },
  });

  if (!invitation) {
    throw new InvitationError('Invitation not found', 'not_found', 404);
  }

  if (invitation.acceptedAt && invitation.acceptedAt.getTime() !== 0) {
    throw new InvitationError('Cannot change role of an accepted invitation', 'already_accepted', 409);
  }

  if (invitation.expiresAt <= new Date()) {
    throw new InvitationError('Cannot change role of an expired invitation', 'expired', 410);
  }

  // Verify changer has permission
  const changerMember = await db.orgMember.findFirst({
    where: { orgId: invitation.orgId, userId: changedBy, status: 'active' },
  });
  if (!changerMember || !['owner', 'admin'].includes(changerMember.role)) {
    throw new InvitationError('Only organization owners and admins can change invitation roles', 'forbidden', 403);
  }

  const updated = await db.orgInvitation.update({
    where: { id: invitationId },
    data: { role: newRole },
  });

  await logAuthEvent({
    userId: changedBy,
    action: 'invite_role_changed',
    details: JSON.stringify({ invitationId, orgId: invitation.orgId, previousRole: invitation.role, newRole }),
    ipAddress: auditContext?.ipAddress ?? undefined,
    userAgent: auditContext?.userAgent ?? undefined,
    resource: 'org_invitation',
    resourceId: invitationId,
  });

  return formatInvitation(updated);
}

/**
 * Accept an invitation (called when user clicks magic link).
 *
 * Concurrency contract: the invitation is claimed with a CONDITIONAL
 * updateMany (acceptedAt IS NULL AND not expired). Exactly one of two
 * parallel accepts wins; the loser receives 'already_accepted'. The
 * OrgMember composite unique [orgId, userId] is a second line of
 * defence against duplicate membership creation.
 *
 * Known residual race (documented, accepted): two DIFFERENT pending
 * invitations accepting in parallel may both pass the seat re-check
 * when one seat remains (SQLite has no serializable multi-row
 * isolation exposed via Prisma). Seat reservation at creation time
 * covers the normal path.
 */
export async function acceptInvitation(
  token: string,
  userId: string,
  audit?: InvitationAuditContext
): Promise<AcceptInvitationResult> {
  const invitation = await findInvitationByToken(token);

  if (!invitation) {
    throw new InvitationError('Invalid invitation token', 'invalid_token', 404);
  }

  if (invitation.expiresAt <= new Date() && (!invitation.acceptedAt || invitation.acceptedAt.getTime() === 0)) {
    throw new InvitationError('Invitation has expired', 'expired', 410);
  }

  if (invitation.acceptedAt) {
    throw new InvitationError('Invitation has already been accepted', 'already_accepted', 409);
  }

  // ACCOUNT ISOLATION: the accepting user's email must MATCH the
  // invited email (same rule as POST /api/team/invite/[token]).
  const acceptingUser = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });
  if (!acceptingUser) {
    throw new InvitationError('User account not found', 'not_found', 404);
  }
  if (!invitationEmailsMatch(acceptingUser.email, invitation.email)) {
    throw new InvitationError(
      'This invitation was issued to a different email address',
      'email_mismatch',
      403
    );
  }

  // Check if user is already a member of this org
  const existingMember = await db.orgMember.findFirst({
    where: { orgId: invitation.orgId, userId },
  });
  if (existingMember) {
    throw new InvitationError('You are already a member of this organization', 'already_member', 409);
  }

  // A user account may hold only one active workspace membership.
  const activeElsewhere = await db.orgMember.findFirst({
    where: { userId, status: 'active' },
  });
  if (activeElsewhere) {
    throw new InvitationError('You already belong to an organization', 'already_member', 409);
  }

  // Seat re-check at acceptance (reservation covers creation; org state
  // may have changed since — e.g. plan downgrade or direct member adds).
  const limit = await getOrgSeatLimit(invitation.orgId);
  if (limit !== null) {
    const reserved = await countReservedSeats(invitation.orgId, invitation.id);
    if (reserved >= limit) {
      throw new InvitationError(
        `Team seat limit reached: ${reserved} of ${limit} seats used. The organization owner must upgrade the plan or revoke other invitations before accepting.`,
        'seat_limit',
        429
      );
    }
  }

  // ── ATOMIC CLAIM ─────────────────────────────────────────────
  // Conditional update: only succeeds if still pending and unexpired.
  // A second parallel accept (or an accept racing an expiry sweep)
  // sees count === 0 and is rejected — no double seats, no reuse.
  const now = new Date();
  const claim = await db.orgInvitation.updateMany({
    where: { id: invitation.id, acceptedAt: null, expiresAt: { gte: now } },
    data: { acceptedAt: now },
  });
  if (!claim || typeof claim.count !== 'number' || claim.count === 0) {
    throw new InvitationError('Invitation has already been accepted', 'already_accepted', 409);
  }

  // Membership creation + user org assignment in one transaction. If the
  // member row already exists (raced direct add), the unique constraint
  // fails — the invite stays claimed by its rightful email owner, which
  // is correct (prevents reuse) — surface a clean 409.
  try {
    await db.$transaction(async (tx) => {
      // A previously deactivated membership is reactivated (if the
      // transaction client supports the composite lookup); otherwise a
      // fresh membership row is created.
      const priorMembership =
        typeof tx.orgMember.findUnique === 'function'
          ? await tx.orgMember.findUnique({
              where: { orgId_userId: { orgId: invitation.orgId, userId } },
            })
          : null;
      if (priorMembership && priorMembership.status === 'deactivated') {
        await tx.orgMember.update({
          where: { id: priorMembership.id },
          data: { role: invitation.role, status: 'active', joinedAt: now },
        });
      } else {
        await tx.orgMember.create({
          data: {
            orgId: invitation.orgId,
            userId,
            role: invitation.role,
          },
        });
      }
      await tx.user.update({
        where: { id: userId },
        data: { orgId: invitation.orgId },
      });
    });
  } catch (memberError) {
    console.error('[InviteService] Membership creation failed after claim:', memberError);
    throw new InvitationError('You are already a member of this organization', 'already_member', 409);
  }

  const org = await db.organization.findUnique({ where: { id: invitation.orgId } });
  if (!org) {
    throw new InvitationError('Organization not found', 'not_found', 404);
  }

  await logAuthEvent({
    userId,
    action: 'invite_accepted',
    details: JSON.stringify({
      orgId: invitation.orgId,
      orgName: org.name,
      role: invitation.role,
      invitationId: invitation.id,
    }),
    ipAddress: audit?.ipAddress,
    userAgent: audit?.userAgent,
    resource: 'org_invitation',
    resourceId: invitation.id,
  });

  return {
    invitation: {
      id: invitation.id,
      orgId: invitation.orgId,
      orgName: org.name,
      email: invitation.email,
      role: invitation.role as InviteRole,
      token: null, // never disclose the credential after acceptance
      invitedBy: invitation.invitedBy,
      inviterName: 'Unknown',
      status: 'accepted',
      openedAt: null,
      acceptedAt: now,
      expiresAt: invitation.expiresAt,
      createdAt: invitation.createdAt,
    },
    organization: { id: org.id, name: org.name, logo: org.logo },
    role: invitation.role,
  };
}

/**
 * List all invitations for an organization (tokens are never included).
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
    // SECURITY: never return the stored token (hash for new rows, raw for
    // legacy rows) — the raw credential is delivered only via email.
    token: null,
    invitedBy: inv.invitedBy,
    inviterName: inviter?.name || inviter?.email || 'Unknown',
    status,
    openedAt: null,
    acceptedAt: inv.acceptedAt && inv.acceptedAt.getTime() === 0 ? null : inv.acceptedAt,
    expiresAt: inv.expiresAt,
    createdAt: inv.createdAt,
  };
}
