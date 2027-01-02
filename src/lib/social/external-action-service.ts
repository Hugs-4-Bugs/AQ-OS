// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social External Action Service (NEW-03, issue #230)
//
// GOVERNED external actions: request → human approval → execution
// choke point. THE HONEST REFUSAL lives at the choke point:
//
//   - requestExternalAction records a 'pending_approval' action for
//     an APPROVED SocialDraft (any workspace member may request; the
//     draft-only path records the action without a connection).
//   - approveExternalAction is owner/admin ONLY and takes the
//     approver identity from the SESSION actor — never the body.
//   - executeExternalAction is the single choke point for execution.
//     Because AcquisitionOS has no LinkedIn/Instagram API access
//     (SOCIAL_PUBLISHING_BLOCKER), execution sets status 'refused'
//     with the blocker as the refusalReason and an honest outcome
//     JSON { executed:false, apiAccessAvailable:false, handoffPath }.
//     executedAt stays null. A fake 'executed' is NEVER produced.
//     [W4-A] When the authorized provider path IS available (a
//     'connected' connection + configured provider app + stored OAuth
//     token), the REAL publisher runs here (LinkedIn Posts API /
//     Instagram Content Publishing API), a MessageDelivery row tracks
//     the delivery status, bounded retries cover transient failures,
//     duplicate execution per (draft, connection, actionType) is
//     refused, and every attempt is audited.
//     Live provider use is an EXTERNAL DEPENDENCY (app approval);
//     tests drive the boundary fully mocked.
//
// ACTION_AUDIT NOTE: every external action attempt is fully audited
// (social_external_action_requested/approved/refused). The
// social_external_action_executed audit fires ONLY on the authorized
// provider path (W4-A: configured provider + connected account +
// stored OAuth token); otherwise execution refuses honestly and the
// draft library (markSocialDraftHandedOff) remains the supported
// workflow — draft approval + manual hand-off.
//
// Rate limiting: every request carrying a connectionId passes through
// checkConnectionRateLimit (10 per connection per rolling hour).
//
// Tenant scoping: every query is scoped on (userId, orgId); a
// cross-tenant draft or action is reported as not_found (no
// existence leak).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { resolveWorkspaceActor, type WorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import {
  checkConnectionRateLimit,
  SOCIAL_PUBLISHING_BLOCKER,
  type SocialResult,
  type SocialResultCode,
  type SocialSessionUser,
} from '@/lib/social/social-account-service';
import { resolveProviderConfig } from '@/lib/social/publishing/provider-config';
import { isTokenExpired, refreshProviderToken } from '@/lib/social/publishing/oauth';
import { loadProviderToken, storeProviderToken } from '@/lib/social/publishing/token-store';
import { dispatchPublish, type PublishResult } from '@/lib/social/publishing/publishers';

// ── Vocabulary ──────────────────────────────────────────────────────

export const SOCIAL_EXTERNAL_ACTION_TYPES = ['publish', 'message', 'follow'] as const;
export type SocialExternalActionType = (typeof SOCIAL_EXTERNAL_ACTION_TYPES)[number];

export const SOCIAL_EXTERNAL_ACTION_STATUSES = [
  'pending_approval',
  'approved',
  'executed',
  'refused',
  'failed',
] as const;
export type SocialExternalActionStatus = (typeof SOCIAL_EXTERNAL_ACTION_STATUSES)[number];

/** Documented in the service header; asserted by tests. */
export const ACTION_AUDIT_NOTE =
  'Every external action attempt is fully audited (social_external_action_requested/approved/refused/executed/failed). The draft library (markSocialDraftHandedOff) remains the supported workflow for platforms without an authorized provider connection: draft approval + manual hand-off.';

/** The honest hand-off instruction recorded on every refusal. */
export const HANDOFF_PATH =
  'copy the approved draft via the Social Drafts tab and post it manually';

/**
 * [W4-A] Bounded publish retries: at most 3 attempts total for
 * transient (retryable) provider failures — 429/5xx/network — with a
 * small in-process backoff. Non-retryable failures fail fast.
 */
export const MAX_PUBLISH_ATTEMPTS = 3;
const RETRY_DELAY_MS = process.env.NODE_ENV === 'test' ? 0 : 400;

/** [W4-A] Pre-execution plan stored in SocialExternalAction.outcome. */
export interface ActionPlan {
  kind: 'plan';
  /** ISO timestamp; the scheduler (runDueScheduledSocialActions) fires the action then. */
  scheduledFor?: string;
  /** Required for Instagram publishes (platform constraint). */
  mediaUrl?: string;
}

export function parseActionPlan(rawOutcome: string | null | undefined): ActionPlan | null {
  if (!rawOutcome) return null;
  try {
    const parsed = JSON.parse(rawOutcome) as Partial<ActionPlan>;
    if (parsed && parsed.kind === 'plan' && typeof parsed === 'object') {
      return parsed as ActionPlan;
    }
  } catch {
    // Not a plan (e.g. an execution outcome record) — ignore.
  }
  return null;
}

const MAX_NOTES = 500;

// ── Scope, permissions, loading, audit ─────────────────────────────

async function resolveActor(
  user: SocialSessionUser
): Promise<SocialResult<WorkspaceActor>> {
  const resolved = await resolveWorkspaceActor({ id: user.id, orgId: user.orgId });
  if (!resolved.ok) {
    const code: SocialResultCode =
      resolved.code === 'forbidden' ? 'forbidden' : 'not_found';
    return { ok: false, error: resolved.error, code };
  }
  return resolved;
}

/**
 * Members may REQUEST external actions; viewers may not (read-only
 * role). Owners/admins may always request.
 */
function assertCanRequest(actor: WorkspaceActor): { ok: true } | SocialResult<never> {
  if (actor.scope.orgId) {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin' && actor.actorRole !== 'member') {
      return {
        ok: false,
        error: 'External actions can be requested by workspace owners, admins and members (viewers are read-only).',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (actor.actorId !== actor.scope.userId) {
    return {
      ok: false,
      error: 'Personal external actions can only be requested by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/** Approval is owner/admin ONLY — the human accountability gate. */
function assertCanApprove(actor: WorkspaceActor): { ok: true } | SocialResult<never> {
  if (actor.scope.orgId) {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'External actions can only be approved by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (actor.actorId !== actor.scope.userId) {
    return {
      ok: false,
      error: 'Personal external actions can only be approved by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

function loadAction(params: {
  actionId: string;
  userId: string;
  orgId: string | null;
}) {
  return db.socialExternalAction.findFirst({
    where: {
      id: params.actionId,
      userId: params.userId,
      orgId: params.orgId,
    },
  });
}

async function writeAudit(entry: {
  userId: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit — same convention as the CRM routes.
  }
}

// ── Request ──────────────────────────────────────────────────────────

export interface RequestExternalActionInput {
  user: SocialSessionUser;
  /** Optional; when given it must be in-scope AND status 'connected' (unreachable today). */
  connectionId?: string;
  /** Must be an APPROVED SocialDraft in scope (cross-tenant → not_found). */
  draftId: string;
  actionType: string;
  notes?: string;
  /** [W4-A] ISO timestamp — schedule the (already approved) execution. */
  scheduledFor?: string;
  /** [W4-A] Media URL required by Instagram publishing (platform constraint). */
  mediaUrl?: string;
}

export async function requestExternalAction(
  input: RequestExternalActionInput
): Promise<SocialResult<{ action: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertCanRequest(actor);
  if (!gate.ok) return gate;

  if (!SOCIAL_EXTERNAL_ACTION_TYPES.includes(input.actionType as SocialExternalActionType)) {
    return {
      ok: false,
      error: `actionType must be one of: ${SOCIAL_EXTERNAL_ACTION_TYPES.join(', ')}.`,
      code: 'validation',
    };
  }
  if (!input.draftId || typeof input.draftId !== 'string') {
    return {
      ok: false,
      error: 'draftId is required — external actions are recorded against an approved draft.',
      code: 'validation',
    };
  }
  let notes: string | null = null;
  if (input.notes !== undefined && input.notes !== null) {
    const trimmed = String(input.notes).trim();
    if (trimmed.length > MAX_NOTES) {
      return {
        ok: false,
        error: `notes must be at most ${MAX_NOTES} characters.`,
        code: 'validation',
      };
    }
    notes = trimmed.length > 0 ? trimmed : null;
  }

  // [W4-A] Scheduled publishing + Instagram media — plan validation.
  const plan: ActionPlan = { kind: 'plan' };
  if (input.scheduledFor !== undefined && input.scheduledFor !== null) {
    const ts = Date.parse(String(input.scheduledFor));
    if (Number.isNaN(ts)) {
      return {
        ok: false,
        error: 'scheduledFor must be an ISO timestamp.',
        code: 'validation',
      };
    }
    if (ts <= Date.now()) {
      return {
        ok: false,
        error: 'scheduledFor must be in the future — use the draft library for immediate hand-off or approve + execute directly.',
        code: 'validation',
      };
    }
    plan.scheduledFor = new Date(ts).toISOString();
  }
  if (input.mediaUrl !== undefined && input.mediaUrl !== null) {
    const mediaUrl = String(input.mediaUrl);
    if (!/^https?:\/\/.+/.test(mediaUrl)) {
      return {
        ok: false,
        error: 'mediaUrl must be an http(s) URL (Instagram publishing requires hosted media).',
        code: 'validation',
      };
    }
    if (mediaUrl.length > 2048) {
      return { ok: false, error: 'mediaUrl must be at most 2048 characters.', code: 'validation' };
    }
    plan.mediaUrl = mediaUrl;
  }
  const hasPlan = Boolean(plan.scheduledFor || plan.mediaUrl);

  // The draft must be HUMAN-APPROVED and in scope. Org scope shares
  // drafts across the workspace (orgId match); personal scope is the
  // user's own drafts. Cross-tenant → not_found (no existence leak);
  // in-scope but not approved → validation (the honest reason).
  const draftWhere = actor.scope.orgId
    ? { id: input.draftId, orgId: actor.scope.orgId }
    : { id: input.draftId, userId: actor.scope.userId, orgId: null };
  const draft = await db.socialDraft.findFirst({ where: draftWhere });
  if (!draft) {
    return {
      ok: false,
      error: 'Draft not found — external actions are recorded against a SocialDraft in this scope.',
      code: 'not_found',
    };
  }
  if (draft.status !== 'approved') {
    return {
      ok: false,
      error: `Only an APPROVED draft can be requested for an external action (current status: ${draft.status}) — this is the approval boundary.`,
      code: 'validation',
    };
  }

  // Connection routing (optional). A 'connected' connection is
  // unreachable today (markConnected always refuses honestly), so
  // providing a connectionId refuses with the blocker — the
  // draft-only path is the only supported recording path.
  let connectionId: string | null = null;
  if (input.connectionId !== undefined && input.connectionId !== null && input.connectionId !== '') {
    if (typeof input.connectionId !== 'string') {
      return { ok: false, error: 'connectionId must be a string.', code: 'validation' };
    }
    const connection = await db.socialAccountConnection.findFirst({
      where: {
        id: input.connectionId,
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
      },
    });
    if (!connection) {
      return {
        ok: false,
        error: 'Social account connection not found.',
        code: 'not_found',
      };
    }
    if (connection.status !== 'connected') {
      return {
        ok: false,
        error: SOCIAL_PUBLISHING_BLOCKER,
        code: 'validation',
      };
    }
    // REAL rate limiting on every request routed through a connection.
    const rateLimit = checkConnectionRateLimit(connection as { rateLimitState?: string | null });
    if (!rateLimit.ok) {
      return { ok: false, error: rateLimit.error, code: 'rate_limited' };
    }
    await db.socialAccountConnection.update({
      where: { id: connection.id },
      data: { rateLimitState: JSON.stringify(rateLimit.state) },
    });
    connectionId = connection.id;
  }

  const action = await db.socialExternalAction.create({
    data: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      connectionId,
      draftId: draft.id,
      actionType: input.actionType,
      status: 'pending_approval',
      requestedBy: actor.actorId,
      ...(hasPlan ? { outcome: JSON.stringify(plan) } : {}),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'social_external_action_requested',
    resource: 'social_external_action',
    resourceId: (action as { id: string }).id,
    details: {
      actionType: input.actionType,
      draftId: draft.id,
      connectionId,
      note: ACTION_AUDIT_NOTE,
    },
  });

  return { ok: true, action: action as Record<string, unknown> };
}

// ── Approval (owner/admin, approver ALWAYS from the session) ────────

export interface ActionIdInput {
  user: SocialSessionUser;
  actionId: string;
}

export async function approveExternalAction(
  input: ActionIdInput
): Promise<SocialResult<{ action: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertCanApprove(actor);
  if (!gate.ok) return gate;

  const action = await loadAction({
    actionId: input.actionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!action) {
    return { ok: false, error: 'External action not found.', code: 'not_found' };
  }
  if (action.status !== 'pending_approval') {
    return {
      ok: false,
      error: `Only a pending_approval external action can be approved (current: ${action.status}).`,
      code: 'conflict',
    };
  }

  // The approver identity comes from the session actor — this service
  // accepts no approver parameter at all, so a body can never set it.
  const updated = await db.socialExternalAction.update({
    where: { id: action.id },
    data: {
      status: 'approved',
      approvedBy: actor.actorId,
      approvedAt: new Date(),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'social_external_action_approved',
    resource: 'social_external_action',
    resourceId: action.id,
    details: {
      actionType: action.actionType,
      draftId: action.draftId,
      approvedBy: actor.actorId,
    },
  });

  return { ok: true, action: updated as Record<string, unknown> };
}

// ── Execution — THE GOVERNED CHOKE POINT ────────────────────────────
//
// Three outcomes, in order of availability:
//   1. AUTHORIZED PROVIDER PATH (W4-A): connection 'connected' +
//      provider app configured + stored OAuth token → the REAL
//      publisher runs (bounded retries, MessageDelivery tracking,
//      duplicate prevention, audit). Status 'executed' or 'failed'.
//   2. GOVERNED CAPABILITY REFUSAL: the action type has no public
//      provider API (partner-only messaging/follow programs, or
//      Instagram text-only without media) → status 'refused' with the
//      precise program blocker — never a fake.
//   3. THE HONEST REFUSAL: no connection / provider app not
//      configured → status 'refused' with SOCIAL_PUBLISHING_BLOCKER
//      (the pre-W4-A behavior, unchanged).

/** Best-effort MessageDelivery bookkeeping — never blocks execution. */
async function recordDelivery(params: {
  userId: string;
  leadId: string | null;
  channel: string;
  provider: string;
  result: PublishResult;
  content: string;
  recipientId: string | null;
  actionId: string;
  draftId: string | null;
  attempts: number;
}): Promise<string | null> {
  try {
    const sent = params.result.status === 'sent';
    const failed = params.result.status === 'failed';
    const created = await db.messageDelivery.create({
      data: {
        userId: params.userId,
        conversationId: null,
        leadId: params.leadId,
        channel: params.channel,
        provider: params.provider,
        providerMessageId: params.result.providerMessageId,
        direction: 'outbound',
        status: sent ? 'sent' : params.result.status === 'refused' ? 'provider_blocked' : 'failed',
        content: params.content,
        recipientId: params.recipientId,
        metadata: JSON.stringify({
          actionId: params.actionId,
          draftId: params.draftId,
          attempts: params.attempts,
        }),
        errorMessage: sent ? null : params.result.detail,
        errorCategory: params.result.errorCategory,
        retryCount: Math.max(0, params.attempts - 1),
        maxRetries: MAX_PUBLISH_ATTEMPTS - 1,
        sentAt: sent ? new Date() : null,
        failedAt: failed ? new Date() : null,
      },
    });
    return (created as { id: string }).id ?? null;
  } catch {
    // Delivery bookkeeping must never break the governed execution.
    return null;
  }
}

export async function executeExternalAction(
  input: ActionIdInput
): Promise<SocialResult<{ action: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertCanApprove(actor);
  if (!gate.ok) return gate;

  const action = await loadAction({
    actionId: input.actionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!action) {
    return { ok: false, error: 'External action not found.', code: 'not_found' };
  }
  if (action.status !== 'approved') {
    return {
      ok: false,
      error: `Only an approved external action can be executed (current: ${action.status}).`,
      code: 'conflict',
    };
  }

  // [W4-A] Scheduled actions fire at their scheduled time — manual
  // execution before that is refused (the schedule IS the approval).
  const plan = parseActionPlan(action.outcome);
  if (plan?.scheduledFor && Date.parse(plan.scheduledFor) > Date.now()) {
    return {
      ok: false,
      error: `This action is scheduled for ${plan.scheduledFor} — the social-publisher scheduler executes it then; manual execution before the scheduled time is refused.`,
      code: 'conflict',
    };
  }

  // [W4-A] DUPLICATE PREVENTION: the same draft must never be
  // published twice through the same connection for the same action
  // type. An already-executed twin → conflict, no provider call.
  if (action.draftId && action.connectionId) {
    const twin = await db.socialExternalAction.findFirst({
      where: {
        draftId: action.draftId,
        connectionId: action.connectionId,
        actionType: action.actionType,
        status: 'executed',
      },
      select: { id: true },
    });
    if (twin && twin.id !== action.id) {
      return {
        ok: false,
        error: 'Duplicate prevention: this draft was already executed on this connection for this action type — request a new draft for another post.',
        code: 'conflict',
      };
    }
  }

  // THE HONEST REFUSAL (no connection — the draft-only path).
  if (!action.connectionId) {
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'refused',
        refusalReason: SOCIAL_PUBLISHING_BLOCKER,
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: false,
          handoffPath: HANDOFF_PATH,
        }),
      },
    });

    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_refused',
      resource: 'social_external_action',
      resourceId: action.id,
      details: {
        actionType: action.actionType,
        draftId: action.draftId,
        reason: 'no platform API access exists (SOCIAL_PUBLISHING_BLOCKER)',
        handoffPath: HANDOFF_PATH,
      },
    });

    return { ok: true, action: updated as Record<string, unknown> };
  }

  // [W4-A] The authorized provider path begins: load the connection.
  const connection = await db.socialAccountConnection.findFirst({
    where: {
      id: action.connectionId,
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
    },
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }
  if (connection.status !== 'connected') {
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'refused',
        refusalReason: `The connection is ${connection.status} — only a connected, authorized account can execute external actions.`,
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: false,
          handoffPath: HANDOFF_PATH,
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_refused',
      resource: 'social_external_action',
      resourceId: action.id,
      details: {
        actionType: action.actionType,
        draftId: action.draftId,
        reason: `connection status ${connection.status}`,
      },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }

  const availability = resolveProviderConfig(connection.platform);
  if (!availability.configured) {
    // Provider app not configured — the pre-W4-A honest refusal.
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'refused',
        refusalReason: availability.blocker ?? SOCIAL_PUBLISHING_BLOCKER,
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: false,
          handoffPath: HANDOFF_PATH,
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_refused',
      resource: 'social_external_action',
      resourceId: action.id,
      details: {
        actionType: action.actionType,
        draftId: action.draftId,
        reason: 'provider app not configured (external dependency)',
      },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }

  // Load the encrypted OAuth bundle; refresh when expired.
  let bundle = await loadProviderToken({
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
    platform: connection.platform,
  });
  if (!bundle) {
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'failed',
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: true,
          error: 'No stored provider token for the connection — reauthorize via the OAuth flow.',
          errorCategory: 'auth_failure',
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_failed',
      resource: 'social_external_action',
      resourceId: action.id,
      details: { actionType: action.actionType, error: 'missing provider token' },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }
  if (isTokenExpired(bundle)) {
    if (!bundle.refreshToken) {
      const updated = await db.socialExternalAction.update({
        where: { id: action.id },
        data: {
          status: 'failed',
          outcome: JSON.stringify({
            executed: false,
            apiAccessAvailable: true,
            error: 'Provider token expired and no refresh token is stored — reauthorize the connection.',
            errorCategory: 'auth_failure',
          }),
        },
      });
      await writeAudit({
        userId: actor.actorId,
        action: 'social_external_action_failed',
        resource: 'social_external_action',
        resourceId: action.id,
        details: { actionType: action.actionType, error: 'expired token without refresh token' },
      });
      return { ok: true, action: updated as Record<string, unknown> };
    }
    const refreshed = await refreshProviderToken({
      platform: connection.platform,
      refreshToken: bundle.refreshToken,
    });
    if (!refreshed.ok) {
      const updated = await db.socialExternalAction.update({
        where: { id: action.id },
        data: {
          status: 'failed',
          outcome: JSON.stringify({
            executed: false,
            apiAccessAvailable: true,
            error: `Token refresh failed: ${refreshed.error}`,
            errorCategory: refreshed.errorCategory,
          }),
        },
      });
      await writeAudit({
        userId: actor.actorId,
        action: 'social_external_action_failed',
        resource: 'social_external_action',
        resourceId: action.id,
        details: { actionType: action.actionType, error: 'token refresh failed' },
      });
      return { ok: true, action: updated as Record<string, unknown> };
    }
    bundle = {
      ...refreshed.value,
      providerSubjectId: bundle.providerSubjectId,
      providerHandle: bundle.providerHandle,
    };
    try {
      await storeProviderToken({
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        platform: connection.platform,
        bundle,
      });
    } catch {
      // Refresh already succeeded — best-effort persist of the rotated token.
    }
  }

  // Load the draft content to publish.
  if (!action.draftId) {
    const updatedNoDraft = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'failed',
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: true,
          error: 'The action has no draft attached — nothing to publish.',
          errorCategory: 'unknown',
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_failed',
      resource: 'social_external_action',
      resourceId: action.id,
      details: { actionType: action.actionType, error: 'draft missing' },
    });
    return { ok: true, action: updatedNoDraft as Record<string, unknown> };
  }
  const draftWhere = actor.scope.orgId
    ? { id: action.draftId, orgId: actor.scope.orgId }
    : { id: action.draftId, userId: actor.scope.userId, orgId: null };
  const draft = await db.socialDraft.findFirst({ where: draftWhere });
  if (!draft) {
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'failed',
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: true,
          error: 'The draft no longer exists in this scope — nothing to publish.',
          errorCategory: 'unknown',
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_failed',
      resource: 'social_external_action',
      resourceId: action.id,
      details: { actionType: action.actionType, error: 'draft missing' },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }

  // Publish with bounded retries on transient failures.
  let result: PublishResult = {
    status: 'failed',
    providerMessageId: null,
    deliveryStatus: 'failed',
    errorCategory: 'unknown',
    retryable: false,
    detail: 'Not attempted.',
  };
  let attempts = 0;
  while (attempts < MAX_PUBLISH_ATTEMPTS) {
    attempts += 1;
    result = await dispatchPublish({
      actionType: action.actionType,
      platform: connection.platform,
      bundle,
      content: draft.content,
      mediaUrl: plan?.mediaUrl ?? null,
    });
    if (result.status !== 'failed' || !result.retryable) break;
    if (attempts < MAX_PUBLISH_ATTEMPTS && RETRY_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempts));
    }
  }

  const deliveryId = await recordDelivery({
    userId: actor.scope.userId,
    leadId: draft.leadId ?? null,
    channel: connection.platform,
    provider: connection.platform,
    result,
    content: draft.content,
    recipientId: bundle.providerSubjectId,
    actionId: action.id,
    draftId: action.draftId ?? null,
    attempts,
  });

  if (result.status === 'sent') {
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'executed',
        executedAt: new Date(),
        outcome: JSON.stringify({
          executed: true,
          apiAccessAvailable: true,
          providerMessageId: result.providerMessageId,
          deliveryId,
          deliveryStatus: 'sent',
          attempts,
          platform: connection.platform,
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_executed',
      resource: 'social_external_action',
      resourceId: action.id,
      details: {
        actionType: action.actionType,
        draftId: action.draftId,
        platform: connection.platform,
        providerMessageId: result.providerMessageId,
        deliveryId,
        attempts,
      },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }

  if (result.status === 'refused') {
    // Governed capability refusal (partner-only program / platform
    // constraint) — provider IS configured, so apiAccessAvailable is
    // true and the precise program blocker is recorded.
    const updated = await db.socialExternalAction.update({
      where: { id: action.id },
      data: {
        status: 'refused',
        refusalReason: result.detail,
        outcome: JSON.stringify({
          executed: false,
          apiAccessAvailable: true,
          refusal: result.detail,
          handoffPath: HANDOFF_PATH,
          deliveryId,
          deliveryStatus: 'provider_blocked',
        }),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_external_action_refused',
      resource: 'social_external_action',
      resourceId: action.id,
      details: {
        actionType: action.actionType,
        draftId: action.draftId,
        reason: result.detail,
      },
    });
    return { ok: true, action: updated as Record<string, unknown> };
  }

  // Final failure (non-retryable, or retries exhausted).
  const updated = await db.socialExternalAction.update({
    where: { id: action.id },
    data: {
      status: 'failed',
      outcome: JSON.stringify({
        executed: false,
        apiAccessAvailable: true,
        error: result.detail,
        errorCategory: result.errorCategory,
        attempts,
        deliveryId,
        deliveryStatus: 'failed',
      }),
    },
  });
  await writeAudit({
    userId: actor.actorId,
    action: 'social_external_action_failed',
    resource: 'social_external_action',
    resourceId: action.id,
    details: {
      actionType: action.actionType,
      draftId: action.draftId,
      error: result.detail,
      errorCategory: result.errorCategory,
      attempts,
    },
  });
  return { ok: true, action: updated as Record<string, unknown> };
}

// ── Scheduled publishing runner (cron) ─────────────────────────────

/**
 * [W4-A] Execute APPROVED actions whose plan.scheduledFor is due.
 * Called by POST /api/cron/social-publisher (CRON_SECRET protected).
 * Manual execution of a not-yet-due action is refused (see above), so
 * this runner is the only path that fires scheduled publishes.
 */
export async function runDueScheduledSocialActions(options?: {
  limit?: number;
}): Promise<{
  processed: number;
  results: Array<{ actionId: string; status: string }>;
}> {
  const limit = Math.min(Math.max(options?.limit ?? 25, 1), 100);
  const candidates = await db.socialExternalAction.findMany({
    where: {
      status: 'approved',
      outcome: { contains: '"kind":"plan"' },
    },
    orderBy: { createdAt: 'asc' },
    take: limit * 2, // over-fetch; some candidates are not yet due
  });
  const now = Date.now();
  const due: Array<{
    row: { id: string; outcome: string | null; userId: string; orgId: string | null };
    plan: ActionPlan;
  }> = [];
  for (const row of candidates as Array<{
    id: string;
    outcome: string | null;
    userId: string;
    orgId: string | null;
  }>) {
    const plan = parseActionPlan(row.outcome);
    if (!plan || !plan.scheduledFor) continue;
    if (Date.parse(plan.scheduledFor) > now) continue;
    due.push({ row, plan });
    if (due.length >= limit) break;
  }

  const results: Array<{ actionId: string; status: string }> = [];
  for (const entry of due) {
    try {
      const outcome = await executeExternalAction({
        user: { id: entry.row.userId, orgId: entry.row.orgId },
        actionId: entry.row.id,
      });
      results.push({
        actionId: entry.row.id,
        status: outcome.ok
          ? String((outcome.action as { status?: string }).status ?? 'unknown')
          : `error:${outcome.code}`,
      });
    } catch (error) {
      results.push({
        actionId: entry.row.id,
        status: `error:${error instanceof Error ? error.message : 'unknown'}`,
      });
    }
  }
  return { processed: results.length, results };
}

// ── Read paths (workspace members) ──────────────────────────────────

export async function getExternalAction(
  input: ActionIdInput
): Promise<SocialResult<{ action: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;

  const action = await loadAction({
    actionId: input.actionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!action) {
    return { ok: false, error: 'External action not found.', code: 'not_found' };
  }
  return { ok: true, action: action as Record<string, unknown> };
}

export interface ListExternalActionsInput {
  user: SocialSessionUser;
  status?: string;
  actionType?: string;
  limit?: number;
  offset?: number;
}

export async function listExternalActions(
  input: ListExternalActionsInput
): Promise<SocialResult<{ actions: Record<string, unknown>[]; total: number }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;

  const where: Record<string, unknown> = {
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  };
  if (input.status) {
    if (!SOCIAL_EXTERNAL_ACTION_STATUSES.includes(input.status as SocialExternalActionStatus)) {
      return {
        ok: false,
        error: `status must be one of: ${SOCIAL_EXTERNAL_ACTION_STATUSES.join(', ')}.`,
        code: 'validation',
      };
    }
    where.status = input.status;
  }
  if (input.actionType) {
    if (!SOCIAL_EXTERNAL_ACTION_TYPES.includes(input.actionType as SocialExternalActionType)) {
      return {
        ok: false,
        error: `actionType must be one of: ${SOCIAL_EXTERNAL_ACTION_TYPES.join(', ')}.`,
        code: 'validation',
      };
    }
    where.actionType = input.actionType;
  }
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const offset = Math.max(input.offset ?? 0, 0);

  const [actions, total] = await Promise.all([
    db.socialExternalAction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    db.socialExternalAction.count({ where }),
  ]);

  return {
    ok: true,
    actions: actions as Record<string, unknown>[],
    total: (total as number) ?? 0,
  };
}
