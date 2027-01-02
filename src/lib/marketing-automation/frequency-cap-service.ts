// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Engine Frequency Cap Service (NEW-11 S4, issue #256)
//
// ENGINE-LEVEL outbound frequency cap, shared across ALL campaigns of a
// workspace: before any outbound step (email_draft / social_draft) is
// executed, the engine calls checkFrequencyCap(); when the cap is
// reached the membership exits with exitReason 'frequency_capped'.
//
// HONEST v1 LIMITATION (documented, deliberate):
// - NO new tables are allowed in this task, so there is no dedicated
//   per-contact outbound counter table yet. Instead, cap usage is
//   tracked through the AuditLog: every outbound step execution is
//   recorded as an audit row with action 'campaign_outbound_step' and
//   details { contactRef, campaignId, membershipId, key? }, and
//   checkFrequencyCap() counts those rows inside the sliding window
//   (bounded by the narrow action + details-contains + createdAt
//   filters — the LIKE is kept as narrow as the audit-write convention
//   allows). This is exact for events written by this engine, but it
//   is NOT indexed for that lookup and cannot see outbound activity
//   performed outside AcquisitionOS. A dedicated counters table is the
//   documented future refinement.
// - The cap is CONTACT-keyed: memberships without an email-shaped
//   contactRef cannot be capped in v1 (there is no key to count on).
//   The engine documents this and skips the check for such rows.
//
// Scope/tenancy: audit rows for these engine events are written with
// userId = the WORKSPACE SCOPE OWNER id (not the individual admin who
// happened to trigger the run), so the count is stable regardless of
// which owner/admin executed the engine. The details also carry orgId.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

/**
 * Workspace-wide defaults for the engine-level frequency cap. The
 * values are configurable per engine call (advanceCampaign opts);
 * product-owner sign-off on the defaults is still pending.
 */
export const WORKSPACE_FREQUENCY_CAP_DEFAULTS = {
  maxOutboundStepsPerContactPerWindow: 3,
  windowDays: 7,
  pendingOwnerDecision:
    'default values are configurable per engine call; product-owner sign-off on the defaults is pending (documented in the spec)',
} as const;

/** Audit action that counts toward the cap (written on execution). */
export const CAMPAIGN_OUTBOUND_STEP_ACTION = 'campaign_outbound_step';
/** Audit action written when an outbound step was blocked by the cap. */
export const CAMPAIGN_OUTBOUND_STEP_BLOCKED_ACTION = 'campaign_outbound_step_blocked';

export interface FrequencyCapScope {
  /** Workspace scope owner id (org owner for enterprise, the user for personal). */
  userId: string;
  orgId: string | null;
}

export interface FrequencyCapCheck {
  allowed: boolean;
  /** Outbound executions already used inside the window. */
  used: number;
  cap: number;
  windowDays: number;
  pendingOwnerDecision: string;
}

// ── Event recording ─────────────────────────────────────────────────

/**
 * Record ONE outbound step execution (this is what the cap counts).
 * Best-effort: an audit failure never blocks the engine (house
 * convention). Written with userId = scope owner so the count is
 * stable across different admins triggering the engine.
 */
export async function recordOutboundStepEvent(input: {
  scope: FrequencyCapScope;
  contactRef: string;
  campaignId: string;
  membershipId?: string | null;
  /** Optional per-step cap key (CampaignStep.frequencyCapKey). */
  key?: string | null;
  /** The admin/scheduler actor that triggered the run (audit only). */
  triggeredBy?: string;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: input.scope.userId,
        action: CAMPAIGN_OUTBOUND_STEP_ACTION,
        resource: 'campaign',
        resourceId: input.campaignId,
        details: JSON.stringify({
          contactRef: input.contactRef,
          campaignId: input.campaignId,
          membershipId: input.membershipId ?? null,
          key: input.key ?? null,
          orgId: input.scope.orgId,
          triggeredBy: input.triggeredBy ?? input.scope.userId,
        }),
      },
    });
  } catch {
    // Best-effort event write — same convention as writeAudit.
  }
}

// ── Cap check ───────────────────────────────────────────────────────

/**
 * Check the engine-level outbound frequency cap for one contact.
 *
 * - No `key`: the count is ENGINE-LEVEL — every outbound step
 *   execution for the contact across all campaigns in the workspace.
 * - With `key` (a step's frequencyCapKey): only executions recorded
 *   with that same key are counted (a per-key cap lane).
 *
 * Returns the usage so callers can audit the decision honestly.
 */
export async function checkFrequencyCap(input: {
  scope: FrequencyCapScope;
  contactRef: string;
  key?: string | null;
  maxOutboundStepsPerContactPerWindow?: number;
  windowDays?: number;
  now?: Date;
}): Promise<FrequencyCapCheck> {
  const cap =
    typeof input.maxOutboundStepsPerContactPerWindow === 'number' &&
    Number.isFinite(input.maxOutboundStepsPerContactPerWindow) &&
    input.maxOutboundStepsPerContactPerWindow >= 0
      ? Math.floor(input.maxOutboundStepsPerContactPerWindow)
      : WORKSPACE_FREQUENCY_CAP_DEFAULTS.maxOutboundStepsPerContactPerWindow;
  const windowDays =
    typeof input.windowDays === 'number' && Number.isFinite(input.windowDays) && input.windowDays >= 1
      ? Math.floor(input.windowDays)
      : WORKSPACE_FREQUENCY_CAP_DEFAULTS.windowDays;

  const now = input.now ?? new Date();
  const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

  const contactRef = input.contactRef.trim().toLowerCase();

  // Narrow, bounded count: action + workspace owner + contact marker +
  // (optional) key marker + window start. See the header comment for
  // the honest limits of this audit-log-backed v1 implementation.
  const where: Record<string, unknown> = {
    userId: input.scope.userId,
    action: CAMPAIGN_OUTBOUND_STEP_ACTION,
    createdAt: { gte: windowStart },
    details: { contains: `"contactRef":"${contactRef}"` },
  };
  if (input.key) {
    // A second contains predicate on the same column must be
    // AND-composed alongside the first one.
    where.AND = [{ details: { contains: `"key":"${input.key}"` } }];
  }

  let used = 0;
  try {
    used = await db.auditLog.count({ where });
  } catch {
    // Honest failure mode: if the count cannot be read, the cap check
    // fails OPEN (allowed) but reports used: 0 — the engine continues
    // rather than silently exiting every membership. Documented.
    used = 0;
  }

  return {
    allowed: used < cap,
    used,
    cap,
    windowDays,
    pendingOwnerDecision: WORKSPACE_FREQUENCY_CAP_DEFAULTS.pendingOwnerDecision,
  };
}
