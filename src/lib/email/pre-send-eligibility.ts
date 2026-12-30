// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Pre-Send Eligibility (NEW-02)
//
// The single server-side gate every outbound email must pass before
// dispatch. Consolidates (fail-closed on the first hard block):
//   1. Syntax validity.
//   2. Verification status: `invalid` blocks the send. `risky`,
//      `catch_all` and `unknown` are WARNINGS, not blocks — the
//      verified deliverability policy (blocking on unknown) is a
//      product decision left to the owner, and defaulting to hard
//      block would silently stop all outreach where no verification
//      provider is configured. Warnings are returned so callers/UI can
//      surface them.
//   3. Suppression: workspace/personal suppression entries (new),
//      legacy EmailUnsubscribe rows, and recorded hard bounces
//      (existing tables) all block.
//   4. Duplicate-recipient prevention: an already-queued/sending/sent
//      outbound message to the same email within the dedupe window
//      blocks a second dispatch.
//
// This module NEVER sends anything and never performs live provider
// calls. Verification results persist through the verification
// service with source/provider/confidence/freshness.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import {
  verifyEmailAddress,
  isValidEmailSyntax,
  normalizeEmail,
  type EmailVerificationResult,
} from './verification-service';

export interface PreSendCheckInput {
  email: string;
  userId: string;
  orgId?: string | null;
  leadId?: string | null;
  /** Skip the verification lookup (already verified upstream). */
  skipVerification?: boolean;
  /** Skip the duplicate-recipient check (first send of a sequence). */
  skipDuplicateCheck?: boolean;
  /** Dedupe window in hours (default 24). */
  duplicateWindowHours?: number;
}

export interface PreSendBlock {
  code:
    | 'invalid_syntax'
    | 'verification_invalid'
    | 'suppressed'
    | 'unsubscribed'
    | 'hard_bounce'
    | 'duplicate_recipient';
  message: string;
  reason?: string;
}

export interface PreSendWarning {
  code: 'verification_risky' | 'verification_catch_all' | 'verification_unknown' | 'verification_stale';
  message: string;
}

export interface PreSendEligibility {
  eligible: boolean;
  email: string;
  blocks: PreSendBlock[];
  warnings: PreSendWarning[];
  verification: EmailVerificationResult | null;
}

/** Reasons that create/extend a suppression entry. */
export type SuppressionReason = 'unsubscribe' | 'hard_bounce' | 'complaint' | 'manual';

/**
 * Record a suppression entry (workspace-scoped when orgId is given,
 * otherwise personal to the userId). Idempotent on the natural key.
 */
export async function suppressEmail(params: {
  email: string;
  userId: string;
  reason: SuppressionReason;
  orgId?: string | null;
  source?: 'system' | 'import' | 'manual';
  note?: string;
}): Promise<void> {
  const email = normalizeEmail(params.email);
  const orgId = params.orgId ?? null;
  // Service-level dedupe (SQLite treats NULLs as distinct in unique
  // indexes, so look up first, then create or update).
  const existing = await db.emailSuppression.findFirst({
    where: { email, userId: params.userId, orgId },
  });
  if (existing) return;
  await db.emailSuppression.create({
    data: {
      email,
      userId: params.userId,
      orgId,
      reason: params.reason,
      source: params.source ?? 'system',
      note: params.note ?? null,
    },
  });
}

/** Remove a suppression entry (e.g. owner-approved re-engagement). */
export async function unsuppressEmail(params: {
  email: string;
  userId: string;
  orgId?: string | null;
}): Promise<number> {
  const email = normalizeEmail(params.email);
  const res = await db.emailSuppression.deleteMany({
    where: { email, userId: params.userId, orgId: params.orgId ?? null },
  });
  return res.count;
}

export async function checkPreSendEligibility(input: PreSendCheckInput): Promise<PreSendEligibility> {
  const email = normalizeEmail(input.email);
  const blocks: PreSendBlock[] = [];
  const warnings: PreSendWarning[] = [];

  // 1. Syntax — hard block, no DB work needed.
  if (!isValidEmailSyntax(email)) {
    blocks.push({
      code: 'invalid_syntax',
      message: `Email address is syntactically invalid: ${email}`,
    });
    return { eligible: false, email, blocks, warnings, verification: null };
  }

  // 2. Verification (unless the caller already verified upstream).
  let verification: EmailVerificationResult | null = null;
  if (!input.skipVerification) {
    verification = await verifyEmailAddress({ email });
    if (verification.status === 'invalid') {
      blocks.push({
        code: 'verification_invalid',
        message: 'Email address failed verification and cannot receive outreach.',
        reason: verification.detail ?? undefined,
      });
    } else if (verification.status === 'risky') {
      warnings.push({
        code: 'verification_risky',
        message: 'Email address was classified risky by the verification provider.',
      });
    } else if (verification.status === 'catch_all') {
      warnings.push({
        code: 'verification_catch_all',
        message: 'Email domain accepts all recipients (catch-all); deliverability to this mailbox is unconfirmed.',
      });
    } else if (verification.status === 'unknown') {
      warnings.push({
        code: 'verification_unknown',
        message: 'Email deliverability is unverified (no verification provider result).',
      });
    }
  }

  // 3. Suppression — new unified table (personal + workspace scope).
  const suppression = await db.emailSuppression.findFirst({
    where: {
      email,
      OR: [{ userId: input.userId }, ...(input.orgId ? [{ orgId: input.orgId }] : [])],
    },
  });
  if (suppression) {
    blocks.push({
      code: 'suppressed',
      message: 'Email address is on the suppression list.',
      reason: suppression.reason,
    });
  }

  // 3b. Legacy unsubscribe list (global by email — unsubscribe is a
  //     recipient right, not a workspace preference).
  const unsubscribed = await db.emailUnsubscribe.findUnique({ where: { email } });
  if (unsubscribed) {
    blocks.push({
      code: 'unsubscribed',
      message: 'Recipient has unsubscribed from outreach.',
    });
  }

  // 3c. Recorded hard bounces for this user (never re-send after hard bounce).
  const hardBounce = await db.emailBounce.findFirst({
    where: { email, bounceType: 'hard', ...(input.userId ? { userId: input.userId } : {}) },
  });
  if (hardBounce) {
    blocks.push({
      code: 'hard_bounce',
      message: 'Email address has a recorded hard bounce.',
    });
  }

  // 4. Duplicate-recipient prevention within the dedupe window.
  if (!input.skipDuplicateCheck) {
    const windowHours = input.duplicateWindowHours ?? 24;
    const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);
    const duplicate = await db.outreachMessage.findFirst({
      where: {
        userId: input.userId,
        direction: 'outbound',
        channel: 'email',
        status: { in: ['queued', 'sending', 'sent'] },
        OR: [
          { lead: { email } },
          ...(input.leadId ? [{ leadId: input.leadId, channel: 'email' }] : []),
        ],
        createdAt: { gte: since },
      },
    });
    if (duplicate) {
      blocks.push({
        code: 'duplicate_recipient',
        message: `An email to this recipient is already queued/sent within the last ${windowHours}h.`,
      });
    }
  }

  return {
    eligible: blocks.length === 0,
    email,
    blocks,
    warnings,
    verification,
  };
}
