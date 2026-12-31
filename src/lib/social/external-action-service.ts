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
//     executedAt stays null. A fake 'executed' is NEVER produced. If
//     a real platform integration ever lands, this function is the
//     one place that must change.
//
// ACTION_AUDIT NOTE: every external action attempt is fully audited
// (social_external_action_requested/approved/refused). The
// social_external_action_executed audit action NEVER fires today —
// execution always refuses honestly (see executeExternalAction); it
// exists in the vocabulary for the day a real platform integration
// lands. The draft library (social-draft-service.ts,
// markSocialDraftHandedOff) remains the supported workflow —
// approval + manual hand-off.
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
  'Every external action attempt is fully audited (social_external_action_requested/approved/refused). The draft library (markSocialDraftHandedOff) remains the supported workflow: draft approval + manual hand-off.';

/** The honest hand-off instruction recorded on every refusal. */
export const HANDOFF_PATH =
  'copy the approved draft via the Social Drafts tab and post it manually';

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

// ── Execution — THE HONEST REFUSAL (single choke point) ─────────────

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

  // THE HONEST REFUSAL. No platform API access exists, so execution is
  // refused — never faked. status 'refused', refusalReason = the
  // blocker, outcome records the manual hand-off path, and executedAt
  // STAYS NULL. If a real platform integration ever lands, this is
  // the single choke point that must change.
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
