// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Warmup Mailbox Lifecycle Service (NEW-02, issue #226)
//
// A GOVERNED STATE MACHINE for mailbox warmup lifecycle records.
//
// HONESTY CONTRACT (lifecycle machinery only — NO warmup email):
//   - NO warmup provider is authorized (see ACTIVATION_BLOCKER in
//     warmup-provider-registry.ts). This service records lifecycle
//     STATE only: statuses, ramp stages, volume caps and counters.
//     It never sends, fakes, or claims a warmup exchange, and it
//     never asserts any deliverability outcome. No deliverability
//     guarantees are made or implied (per issue #226).
//   - `authorizeProvider` ALWAYS refuses and records the honest
//     'rejected' status with the blocker as the reason. The function
//     exists so the activation gate is real code, not a comment: a
//     provider can only reach 'authorized' when a real, signed
//     contract exists, which this service cannot verify today.
//   - `provisionMailbox` therefore refuses for every mailbox today
//     (it requires a provider config in 'authorized' status, which is
//     unreachable). The path is kept so the gate is explicit.
//   - 'warming'/'active' are LIFECYCLE LABELS. While no provider is
//     authorized they mean "the workspace intends to warm this
//     mailbox" — no warmup email is sent in any state. This is
//     surfaced as a per-mailbox note on every result.
//   - recordWarmupExchange only RECORDS an outcome reported to it; it
//     performs no network operation. While status is 'failed' it
//     works as a HEALTH PROBE record (no counting, no transition) —
//     recovery is gated behind an explicit recoverMailbox call that
//     requires the last recorded exchange to be a success.
//
// NO SCHEDULER IN v1: `resetDailyCounters` exists as an internal
// helper for a future scheduler, but v1 ships NO cron — daily
// counters are only reset when an owner/admin calls it explicitly
// through this function (no route wires it).
//
// PERMISSIONS: every lifecycle operation is DDL — workspace
// owners/admins only (personal scope: the user themself). Actor
// resolution goes through resolveWorkspaceActor; every query is
// tenant-scoped on (userId, orgId). Audits are best-effort.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { resolveWorkspaceActor, type WorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import {
  ACTIVATION_BLOCKER,
  getWarmupProvider,
  listWarmupProviders,
} from '@/lib/email/warmup/warmup-provider-registry';

/** Re-exported for service consumers: surfaced verbatim in results. */
export { ACTIVATION_BLOCKER };

// ── Vocabulary ──────────────────────────────────────────────────────

export const WARMUP_MAILBOX_STATUSES = [
  'not_configured',
  'evaluation',
  'provisioned',
  'warming',
  'active',
  'paused',
  'stopped',
  'failed',
] as const;
export type WarmupMailboxStatus = (typeof WARMUP_MAILBOX_STATUSES)[number];

/**
 * The governed transition map. 'stopped' is TERMINAL (all states may
 * stop; nothing may leave 'stopped'). failed→warming is recovery-only
 * and is additionally gated behind recoverMailbox (a successful health
 * probe is required — see recoverMailbox).
 */
export const WARMUP_STATUS_TRANSITIONS: Readonly<
  Record<WarmupMailboxStatus, readonly WarmupMailboxStatus[]>
> = {
  not_configured: ['evaluation', 'stopped'],
  evaluation: ['provisioned', 'not_configured', 'stopped'],
  provisioned: ['warming', 'stopped', 'failed'],
  warming: ['active', 'paused', 'failed', 'stopped'],
  active: ['paused', 'stopped', 'failed'],
  paused: ['active', 'stopped'],
  failed: ['warming', 'stopped'],
  stopped: [],
};

/** Pure transition check (exported for tests and the UI). */
export function canTransitionWarmupStatus(from: string, to: string): boolean {
  const allowed = WARMUP_STATUS_TRANSITIONS[from as WarmupMailboxStatus];
  if (!allowed) return false;
  return allowed.includes(to as WarmupMailboxStatus);
}

function transitionError(from: string, to: string): string {
  const allowed = WARMUP_STATUS_TRANSITIONS[from as WarmupMailboxStatus] ?? [];
  return `A ${from} warmup mailbox cannot transition to ${to}. Allowed transitions from ${from}: ${
    allowed.length > 0 ? allowed.join(', ') : 'none (terminal)'
  }.`;
}

/**
 * The DISCLOSED DEFAULT RAMP SCHEDULE. Stage 1–4 daily volume caps
 * [5, 10, 20, 40]. This is a disclosed default PENDING OWNER
 * APPROVAL — see docs/product/email/WARMUP-PROVIDER-EVALUATION.md.
 * Caps are lifecycle records only: no warmup email is sent while no
 * provider is authorized.
 */
export interface RampStageSpec {
  stage: number;
  dailyVolumeCap: number;
}

export const DEFAULT_RAMP_SCHEDULE: readonly RampStageSpec[] = [
  { stage: 1, dailyVolumeCap: 5 },
  { stage: 2, dailyVolumeCap: 10 },
  { stage: 3, dailyVolumeCap: 20 },
  { stage: 4, dailyVolumeCap: 40 },
];

export const DEFAULT_RAMP_SCHEDULE_NOTE =
  'Disclosed default pending owner approval — 4 stages with daily caps [5, 10, 20, 40]. See docs/product/email/WARMUP-PROVIDER-EVALUATION.md.';

/** Auto-pause threshold for consecutive provider failures. */
export const AUTO_PAUSE_FAILURE_THRESHOLD = 3;
export const AUTO_PAUSE_REASON = 'auto-paused: 3 consecutive provider failures';

const MAX_DISPLAY_NAME = 100;
const MAX_DAILY_VOLUME_CAP = 200;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Session-shaped user (what withAuth provides). */
export interface WarmupSessionUser {
  id: string;
  orgId: string | null;
}

export type WarmupResultCode = 'validation' | 'not_found' | 'forbidden' | 'conflict';

export type WarmupFailure = {
  ok: false;
  error: string;
  code: WarmupResultCode;
  /** Present on activation-gate refusals (authorizeProvider/provisionMailbox). */
  activationRequirements?: string[];
};

export type WarmupResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | WarmupFailure;

export type WarmupMailboxWithNote = Record<string, unknown> & {
  honestStatusNote: string;
};

// ── Scope, permissions, loading, audit ──────────────────────────────

async function resolveActor(
  user: WarmupSessionUser
): Promise<WarmupResult<WorkspaceActor>> {
  const resolved = await resolveWorkspaceActor({ id: user.id, orgId: user.orgId });
  if (!resolved.ok) {
    // resolveWorkspaceActor only fails with not_found/forbidden — map
    // onto the warmup codes explicitly (never widen silently).
    const code: WarmupResultCode = resolved.code === 'forbidden' ? 'forbidden' : 'not_found';
    return { ok: false, error: resolved.error, code };
  }
  return resolved;
}

/**
 * DDL permission gate — REAL enforcement (not just route-level):
 * warmup lifecycle management is owners/admins only. In personal
 * scope the acting user is the implicit owner of their mailboxes.
 */
function assertWarmupAdmin(actor: WorkspaceActor): { ok: true } | WarmupFailure {
  if (actor.scope.orgId) {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Warmup mailboxes can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (actor.actorId !== actor.scope.userId) {
    return {
      ok: false,
      error: 'Personal warmup mailboxes can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/** Tenant-scoped mailbox lookup. The scope filter is always applied. */
function loadMailbox(params: {
  mailboxId: string;
  userId: string;
  orgId: string | null;
}) {
  return db.warmupMailbox.findFirst({
    where: {
      id: params.mailboxId,
      userId: params.userId,
      orgId: params.orgId,
    },
  });
}

/** Best-effort audit write (house convention: failures never block). */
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

/**
 * Per-status honest note, surfaced on every mailbox the service
 * returns. The point: lifecycle states are INTENT records; no warmup
 * email is sent in any state while no provider is authorized.
 */
export function warmupStatusNote(status: string): string {
  switch (status) {
    case 'not_configured':
      return 'No provider selected — no warmup email is sent.';
    case 'evaluation':
      return 'Provider under evaluation — no warmup email is sent (no provider is authorized today).';
    case 'provisioned':
      return 'Provisioning metadata only — no warmup email is sent (no provider is authorized today).';
    case 'warming':
      return 'Lifecycle state recorded only — NO warmup email is sent while no provider is authorized (see activationBlocker).';
    case 'active':
      return 'Lifecycle state recorded only — NO warmup email is sent while no provider is authorized (see activationBlocker).';
    case 'paused':
      return 'Paused — no warmup email is sent.';
    case 'failed':
      return 'Failed — no warmup email is sent. Recovery requires a successful health probe (recordWarmupExchange success) before recoverMailbox.';
    case 'stopped':
      return 'Stopped (terminal) — no warmup email is sent.';
    default:
      return 'Unknown lifecycle status — no warmup email is sent.';
  }
}

function withHonestNotes<T extends { status: string }>(mailbox: T): WarmupMailboxWithNote {
  return { ...(mailbox as Record<string, unknown>), honestStatusNote: warmupStatusNote(mailbox.status) };
}

// ── Mailbox CRUD ────────────────────────────────────────────────────

export interface CreateWarmupMailboxInput {
  user: WarmupSessionUser;
  emailAddress: string;
  displayName?: string;
}

export async function createMailbox(
  input: CreateWarmupMailboxInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const emailAddress = (input.emailAddress ?? '').trim().toLowerCase();
  if (!emailAddress || !EMAIL_REGEX.test(emailAddress)) {
    return {
      ok: false,
      error: 'emailAddress must be a valid email address.',
      code: 'validation',
    };
  }
  let displayName: string | null = null;
  if (input.displayName !== undefined && input.displayName !== null) {
    const trimmed = String(input.displayName).trim();
    if (trimmed.length > MAX_DISPLAY_NAME) {
      return {
        ok: false,
        error: `displayName must be at most ${MAX_DISPLAY_NAME} characters.`,
        code: 'validation',
      };
    }
    displayName = trimmed.length > 0 ? trimmed : null;
  }

  // Uniqueness per scope — one lifecycle record per mailbox address.
  const existing = await db.warmupMailbox.findFirst({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      emailAddress,
    },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A warmup mailbox record for ${emailAddress} already exists in this scope.`,
      code: 'conflict',
    };
  }

  const mailbox = await db.warmupMailbox.create({
    data: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      emailAddress,
      displayName,
      providerKey: null,
      status: 'not_configured',
      rampStage: 0,
      dailyVolumeCap: 0,
      sentToday: 0,
      consecutiveFailures: 0,
      createdBy: actor.actorId,
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_created',
    resource: 'warmup_mailbox',
    resourceId: (mailbox as { id: string }).id,
    details: { emailAddress, status: 'not_configured' },
  });

  return { ok: true, mailbox: withHonestNotes(mailbox as { status: string }) };
}

export interface UpdateWarmupMailboxInput {
  user: WarmupSessionUser;
  mailboxId: string;
  displayName?: string;
  dailyVolumeCap?: number;
}

export async function updateMailbox(
  input: UpdateWarmupMailboxInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }

  const data: Record<string, unknown> = {};
  if (input.displayName !== undefined) {
    const trimmed = String(input.displayName).trim();
    if (trimmed.length > MAX_DISPLAY_NAME) {
      return {
        ok: false,
        error: `displayName must be at most ${MAX_DISPLAY_NAME} characters.`,
        code: 'validation',
      };
    }
    data.displayName = trimmed.length > 0 ? trimmed : null;
  }
  if (input.dailyVolumeCap !== undefined) {
    const cap = input.dailyVolumeCap;
    if (!Number.isInteger(cap) || cap < 0 || cap > MAX_DAILY_VOLUME_CAP) {
      return {
        ok: false,
        error: `dailyVolumeCap must be an integer between 0 and ${MAX_DAILY_VOLUME_CAP}.`,
        code: 'validation',
      };
    }
    if (cap > 0 && mailbox.status !== 'warming' && mailbox.status !== 'active') {
      return {
        ok: false,
        error: `dailyVolumeCap cannot be set to ${cap} while the mailbox is ${mailbox.status} — volume caps apply during warming/active.`,
        code: 'validation',
      };
    }
    data.dailyVolumeCap = cap;
  }
  if (Object.keys(data).length === 0) {
    return {
      ok: false,
      error: 'Nothing to update — provide displayName and/or dailyVolumeCap.',
      code: 'validation',
    };
  }

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data,
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_updated',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { fields: Object.keys(data), emailAddress: mailbox.emailAddress },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

// ── Provider evaluation & the authorization gate ─────────────────────

export interface StartEvaluationInput {
  user: WarmupSessionUser;
  mailboxId: string;
  providerKey: string;
}

/** Evaluation criteria — mirrored from the evaluation document. */
export const WARMUP_EVALUATION_CRITERIA = [
  'exchange_authenticity',
  'deliverability_research_ethics',
  'volume_caps',
  'monitoring',
  'data_handling',
  'cancellation',
] as const;

function evaluationNotesRecord(): Record<string, unknown> {
  return {
    criteria: [...WARMUP_EVALUATION_CRITERIA],
    evaluationDoc: 'docs/product/email/WARMUP-PROVIDER-EVALUATION.md',
    note: 'Evaluation record opened. No provider is authorized: warmup exchanges are NOT operational (see ACTIVATION_BLOCKER).',
  };
}

export async function startEvaluation(
  input: StartEvaluationInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const provider = input.providerKey ? getWarmupProvider(input.providerKey) : null;
  if (!provider) {
    return {
      ok: false,
      error: `Unknown warmup provider "${input.providerKey}" — providerKey must be one of: ${listWarmupProviders()
        .map((p) => p.key)
        .join(', ')}.`,
      code: 'validation',
    };
  }

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'not_configured') {
    return {
      ok: false,
      error: transitionError(mailbox.status, 'evaluation'),
      code: 'validation',
    };
  }

  // Provider config: one row per (scope, provider). Opening an
  // evaluation creates it (status 'evaluation'); an already-rejected
  // provider cannot be silently re-opened — that is the honest gate.
  const existingConfig = await db.warmupProviderConfig.findFirst({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      providerKey: provider.key,
    },
  });
  if (existingConfig && existingConfig.status === 'rejected') {
    return {
      ok: false,
      error: `Provider "${provider.key}" was rejected for this scope and cannot re-enter evaluation. ${ACTIVATION_BLOCKER}`,
      code: 'conflict',
    };
  }

  const notes = JSON.stringify(evaluationNotesRecord());
  if (existingConfig) {
    await db.warmupProviderConfig.update({
      where: { id: existingConfig.id },
      data: { status: 'evaluation', evaluationNotes: notes },
    });
  } else {
    await db.warmupProviderConfig.create({
      data: {
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        providerKey: provider.key,
        status: 'evaluation',
        evaluationNotes: notes,
        config: '{}',
        createdBy: actor.actorId,
      },
    });
  }

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: { status: 'evaluation', providerKey: provider.key },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_provider_status_changed',
    resource: 'warmup_provider_config',
    resourceId: (existingConfig as { id?: string } | null)?.id ?? provider.key,
    details: {
      providerKey: provider.key,
      from: existingConfig?.status ?? null,
      to: 'evaluation',
      mailboxId: mailbox.id,
    },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

export interface AuthorizeProviderInput {
  user: WarmupSessionUser;
  providerKey: string;
}

/**
 * THE ACTIVATION GATE — ALWAYS REFUSES today.
 *
 * A provider can only reach 'authorized' when a real, signed provider
 * contract exists — something this service CANNOT verify (no provider
 * has been engaged, no credentials exist). Every call records the
 * honest 'rejected' status with ACTIVATION_BLOCKER as the reason and
 * returns the refusal, so the gate is enforced code, not a comment.
 */
export async function authorizeProvider(
  input: AuthorizeProviderInput
): Promise<WarmupFailure & { activationRequirements?: string[] }> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const provider = input.providerKey ? getWarmupProvider(input.providerKey) : null;
  if (!provider) {
    return {
      ok: false,
      error: `Unknown warmup provider "${input.providerKey}" — providerKey must be one of: ${listWarmupProviders()
        .map((p) => p.key)
        .join(', ')}.`,
      code: 'validation',
    };
  }

  const existingConfig = await db.warmupProviderConfig.findFirst({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      providerKey: provider.key,
    },
  });
  const refusalNotes = JSON.stringify({
    decision: 'authorization_refused',
    reason: ACTIVATION_BLOCKER,
    decidedAt: new Date().toISOString(),
  });
  if (existingConfig) {
    await db.warmupProviderConfig.update({
      where: { id: existingConfig.id },
      data: { status: 'rejected', evaluationNotes: refusalNotes },
    });
  } else {
    await db.warmupProviderConfig.create({
      data: {
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        providerKey: provider.key,
        status: 'rejected',
        evaluationNotes: refusalNotes,
        config: '{}',
        createdBy: actor.actorId,
      },
    });
  }

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_provider_status_changed',
    resource: 'warmup_provider_config',
    resourceId: (existingConfig as { id?: string } | null)?.id ?? provider.key,
    details: {
      providerKey: provider.key,
      from: existingConfig?.status ?? null,
      to: 'rejected',
      reason: 'no authorized provider contract exists (ACTIVATION_BLOCKER)',
    },
  });

  // The honest refusal — the provider config is now 'rejected'.
  return {
    ok: false,
    error: ACTIVATION_BLOCKER,
    code: 'validation',
    activationRequirements: provider.activationRequirements,
  };
}

// ── Lifecycle transitions ───────────────────────────────────────────

export interface MailboxActionInput {
  user: WarmupSessionUser;
  mailboxId: string;
}

/**
 * evaluation→provisioned. ONLY possible when the mailbox's provider
 * config status is 'authorized' — which is UNREACHABLE today (see
 * authorizeProvider: authorization always refuses honestly). This
 * refusal is the documented behavior, asserted by tests.
 */
export async function provisionMailbox(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'evaluation') {
    return {
      ok: false,
      error: transitionError(mailbox.status, 'provisioned'),
      code: 'validation',
    };
  }
  if (!mailbox.providerKey) {
    return {
      ok: false,
      error: 'The mailbox has no provider selected — start an evaluation first.',
      code: 'validation',
    };
  }
  const provider = getWarmupProvider(mailbox.providerKey);
  const config = await db.warmupProviderConfig.findFirst({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      providerKey: mailbox.providerKey,
    },
  });
  if (!config || config.status !== 'authorized') {
    // The honest blocker: no authorized provider contract exists.
    return {
      ok: false,
      error: ACTIVATION_BLOCKER,
      code: 'validation',
      activationRequirements: provider?.activationRequirements ?? [],
    };
  }

  // Unreachable today — kept so the gate above is the single choke
  // point when a real contract ever exists.
  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: { status: 'provisioned', lastActivityAt: new Date() },
  });
  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_updated',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { action: 'provision', providerKey: mailbox.providerKey },
  });
  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

/** provisioned→warming; applies ramp stage 1 + its schedule cap. */
export async function beginWarming(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'provisioned') {
    return {
      ok: false,
      error: transitionError(mailbox.status, 'warming'),
      code: 'validation',
    };
  }

  const stageOne = DEFAULT_RAMP_SCHEDULE[0];
  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: {
      status: 'warming',
      rampStage: stageOne.stage,
      dailyVolumeCap: stageOne.dailyVolumeCap,
      sentToday: 0,
      consecutiveFailures: 0,
      pauseReason: null,
      lastActivityAt: new Date(),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_updated',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: {
      action: 'begin_warming',
      rampStage: stageOne.stage,
      dailyVolumeCap: stageOne.dailyVolumeCap,
    },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

export interface RecordWarmupExchangeInput extends MailboxActionInput {
  success: boolean;
}

export type RecordWarmupExchangeResult =
  | {
      ok: true;
      mailbox: WarmupMailboxWithNote;
      /** true when the exchange counted toward sentToday. */
      counted: boolean;
      /** true while status 'failed' — a health-probe record, no counting. */
      healthProbe: boolean;
      /** true when this failure auto-paused the mailbox. */
      autoPaused: boolean;
    }
  | (WarmupFailure & { overCap?: true });

/**
 * RECORD an exchange outcome (the caller's report — no network
 * operation happens here and no warmup email is sent by this product).
 *
 * - warming/active + success: sentToday+1, never above the cap. At
 *   cap, the call returns the honest over-cap refusal WITHOUT
 *   counting (no db write).
 * - warming/active + failure: consecutiveFailures+1; 3 consecutive
 *   failures auto-pause with AUTO_PAUSE_REASON (audited).
 * - failed: HEALTH PROBE mode — the record is kept (lastActivityAt,
 *   consecutiveFailures) but nothing counts and no transition
 *   happens; recovery is gated behind recoverMailbox.
 * - any other status: validation error naming the allowed transitions.
 */
export async function recordWarmupExchange(
  input: RecordWarmupExchangeInput
): Promise<RecordWarmupExchangeResult> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }

  if (mailbox.status === 'warming' || mailbox.status === 'active') {
    if (input.success) {
      if (mailbox.dailyVolumeCap <= 0) {
        return {
          ok: false,
          code: 'validation',
          overCap: true,
          error:
            'No daily volume cap is set — the exchange was NOT counted. A cap is applied by beginWarming/advanceRampStage or by setting dailyVolumeCap during warming/active.',
        };
      }
      if (mailbox.sentToday >= mailbox.dailyVolumeCap) {
        // Honest over-cap refusal: the exchange is NOT counted.
        return {
          ok: false,
          code: 'validation',
          overCap: true,
          error: `Daily volume cap reached (${mailbox.sentToday}/${mailbox.dailyVolumeCap}) — the exchange was NOT counted. No warmup email is sent while no provider is authorized (see activationBlocker).`,
        };
      }
      const updated = await db.warmupMailbox.update({
        where: { id: mailbox.id },
        data: {
          sentToday: mailbox.sentToday + 1,
          lastActivityAt: new Date(),
          consecutiveFailures: 0,
        },
      });
      return {
        ok: true,
        mailbox: withHonestNotes(updated as { status: string }),
        counted: true,
        healthProbe: false,
        autoPaused: false,
      };
    }

    // Failure while warming/active.
    const failures = mailbox.consecutiveFailures + 1;
    const shouldAutoPause = failures >= AUTO_PAUSE_FAILURE_THRESHOLD;
    const updated = await db.warmupMailbox.update({
      where: { id: mailbox.id },
      data: {
        consecutiveFailures: failures,
        lastActivityAt: new Date(),
        ...(shouldAutoPause
          ? { status: 'paused', pauseReason: AUTO_PAUSE_REASON }
          : {}),
      },
    });
    if (shouldAutoPause) {
      await writeAudit({
        userId: actor.actorId,
        action: 'warmup_mailbox_paused',
        resource: 'warmup_mailbox',
        resourceId: mailbox.id,
        details: {
          reason: AUTO_PAUSE_REASON,
          consecutiveFailures: failures,
          auto: true,
        },
      });
    }
    return {
      ok: true,
      mailbox: withHonestNotes(updated as { status: string }),
      counted: false,
      healthProbe: false,
      autoPaused: shouldAutoPause,
    };
  }

  if (mailbox.status === 'failed') {
    // HEALTH PROBE: recorded, never counted, no transition. A success
    // clears the failure streak so recoverMailbox can gate on it.
    const updated = await db.warmupMailbox.update({
      where: { id: mailbox.id },
      data: {
        consecutiveFailures: input.success ? 0 : mailbox.consecutiveFailures + 1,
        lastActivityAt: new Date(),
      },
    });
    return {
      ok: true,
      mailbox: withHonestNotes(updated as { status: string }),
      counted: false,
      healthProbe: true,
      autoPaused: false,
    };
  }

  return {
    ok: false,
    code: 'validation',
    error: `Exchanges can only be recorded while warming or active, or as a health probe while failed (current: ${mailbox.status}). ${transitionError(
      mailbox.status,
      'warming'
    )}`,
  };
}

/**
 * failed→warming — RECOVERY ONLY, and only when the last recorded
 * exchange was a success (lastActivityAt set and the failure streak
 * cleared by a successful health probe).
 */
export async function recoverMailbox(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'failed') {
    return {
      ok: false,
      error: transitionError(mailbox.status, 'warming'),
      code: 'validation',
    };
  }
  const lastExchangeSucceeded =
    mailbox.lastActivityAt !== null && mailbox.consecutiveFailures === 0;
  if (!lastExchangeSucceeded) {
    return {
      ok: false,
      error:
        'Recovery requires a successful health probe first — record a successful exchange while the mailbox is failed (recordWarmupExchange with success=true), then recover.',
      code: 'validation',
    };
  }

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: {
      status: 'warming',
      pauseReason: null,
      lastActivityAt: new Date(),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_updated',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { action: 'recover', from: 'failed', to: 'warming' },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

export interface PauseMailboxInput extends MailboxActionInput {
  reason?: string;
}

/** warming/active→paused (reason optional, ≤300 chars). */
export async function pauseMailbox(
  input: PauseMailboxInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'warming' && mailbox.status !== 'active') {
    return {
      ok: false,
      error: transitionError(mailbox.status, 'paused'),
      code: 'validation',
    };
  }
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    const trimmed = String(input.reason).trim();
    if (trimmed.length > 300) {
      return {
        ok: false,
        error: 'Pause reason must be at most 300 characters.',
        code: 'validation',
      };
    }
    reason = trimmed.length > 0 ? trimmed : null;
  }

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: { status: 'paused', pauseReason: reason },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_paused',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { reason: reason ?? 'paused by owner/admin' },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

/**
 * paused→warming (or →active when the ramp schedule was already
 * completed). Nothing extra is stored: the target is derived from
 * rampStage. consecutiveFailures is reset — a resumed mailbox gets
 * a fresh consecutive-failure window.
 */
export async function resumeMailbox(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'paused') {
    const allowed = WARMUP_STATUS_TRANSITIONS[mailbox.status as WarmupMailboxStatus] ?? [];
    return {
      ok: false,
      error: `Resume is only allowed from paused (current: ${mailbox.status}). Allowed transitions from ${mailbox.status}: ${
        allowed.length > 0 ? allowed.join(', ') : 'none (terminal)'
      }.`,
      code: 'validation',
    };
  }
  const target: WarmupMailboxStatus =
    mailbox.rampStage >= DEFAULT_RAMP_SCHEDULE.length ? 'active' : 'warming';

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: {
      status: target,
      pauseReason: null,
      consecutiveFailures: 0,
      lastActivityAt: new Date(),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_resumed',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { to: target },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

/** Any non-stopped state→stopped. TERMINAL — nothing leaves 'stopped'. */
export async function stopMailbox(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status === 'stopped') {
    return {
      ok: false,
      error: transitionError('stopped', 'stopped'),
      code: 'validation',
    };
  }

  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    // A stopped mailbox sends nothing — the cap is cleared.
    data: { status: 'stopped', dailyVolumeCap: 0, pauseReason: null },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_stopped',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { from: mailbox.status },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

/**
 * warming→next ramp stage (bounded by DEFAULT_RAMP_SCHEDULE length).
 * Advancing past the final stage completes the ramp: status→active
 * with the final stage cap.
 */
export async function advanceRampStage(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  if (mailbox.status !== 'warming') {
    return {
      ok: false,
      error: `Ramp stages can only advance while warming (current: ${mailbox.status}).`,
      code: 'validation',
    };
  }

  const currentStage = mailbox.rampStage < 1 ? 1 : mailbox.rampStage;
  const finalSpec = DEFAULT_RAMP_SCHEDULE[DEFAULT_RAMP_SCHEDULE.length - 1];

  if (currentStage >= DEFAULT_RAMP_SCHEDULE.length) {
    // Ramp completed → active at the final stage cap.
    const updated = await db.warmupMailbox.update({
      where: { id: mailbox.id },
      data: {
        status: 'active',
        rampStage: finalSpec.stage,
        dailyVolumeCap: finalSpec.dailyVolumeCap,
        lastActivityAt: new Date(),
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'warmup_mailbox_updated',
      resource: 'warmup_mailbox',
      resourceId: mailbox.id,
      details: { action: 'ramp_completed', finalStage: finalSpec.stage },
    });
    return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
  }

  const nextSpec = DEFAULT_RAMP_SCHEDULE[currentStage]; // stage currentStage+1
  const updated = await db.warmupMailbox.update({
    where: { id: mailbox.id },
    data: {
      rampStage: nextSpec.stage,
      dailyVolumeCap: nextSpec.dailyVolumeCap,
      lastActivityAt: new Date(),
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'warmup_mailbox_updated',
    resource: 'warmup_mailbox',
    resourceId: mailbox.id,
    details: { action: 'advance_ramp_stage', toStage: nextSpec.stage },
  });

  return { ok: true, mailbox: withHonestNotes(updated as { status: string }) };
}

// ── Read paths ───────────────────────────────────────────────────────

export async function getWarmupMailbox(
  input: MailboxActionInput
): Promise<WarmupResult<{ mailbox: WarmupMailboxWithNote; activationBlocker: string }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const mailbox = await loadMailbox({
    mailboxId: input.mailboxId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!mailbox) {
    return { ok: false, error: 'Warmup mailbox not found.', code: 'not_found' };
  }
  return {
    ok: true,
    mailbox: withHonestNotes(mailbox as { status: string }),
    activationBlocker: ACTIVATION_BLOCKER,
  };
}

export interface WarmupProviderCapabilities {
  maxMailboxes: number;
  supportsRampControl: boolean;
  supportsMonitoring: boolean;
  supportsPauseResume: boolean;
}

/** Registry listing shape used by the overview (authorizationState resolved). */
export interface WarmupProviderListing {
  key: string;
  displayName: string;
  description: string;
  capabilities: WarmupProviderCapabilities;
  authorizationState: string;
  activationRequirements: string[];
}

/**
 * The honest overview for owners/admins: mailboxes with per-mailbox
 * honest status notes, the ACTIVATION_BLOCKER verbatim, the registry
 * with each provider's authorizationState + activationRequirements,
 * the per-scope provider configs, and the disclosed ramp schedule.
 */
export async function getWarmupOverview(
  input: WarmupSessionUser
): Promise<
  WarmupResult<{
    mailboxes: WarmupMailboxWithNote[];
    activationBlocker: string;
    providers: WarmupProviderListing[];
    providerConfigs: Record<string, unknown>[];
    defaultRampSchedule: readonly RampStageSpec[];
    defaultRampScheduleNote: string;
    notes: string[];
  }>
> {
  const actor = await resolveActor(input);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const [mailboxes, providerConfigs] = await Promise.all([
    db.warmupMailbox.findMany({
      where: { userId: actor.scope.userId, orgId: actor.scope.orgId },
      orderBy: { createdAt: 'desc' },
    }),
    db.warmupProviderConfig.findMany({
      where: { userId: actor.scope.userId, orgId: actor.scope.orgId },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return {
    ok: true,
    mailboxes: (mailboxes as { status: string }[]).map((m) => withHonestNotes(m)),
    activationBlocker: ACTIVATION_BLOCKER,
    providers: listWarmupProviders().map((p) => ({
      key: p.key,
      displayName: p.displayName,
      description: p.description,
      capabilities: p.capabilities,
      authorizationState: p.authorizationState(),
      activationRequirements: p.activationRequirements,
    })),
    providerConfigs: providerConfigs as Record<string, unknown>[],
    defaultRampSchedule: DEFAULT_RAMP_SCHEDULE,
    defaultRampScheduleNote: DEFAULT_RAMP_SCHEDULE_NOTE,
    notes: [
      'Warmup lifecycle records only — no warmup email is sent in any state while no provider is authorized.',
      'No deliverability guarantees are made or implied by any warmup status (issue #226).',
      'No scheduler ships in v1: daily counters (sentToday) are only reset by resetDailyCounters, which no route wires today.',
    ],
  };
}

/**
 * Internal helper for a FUTURE scheduler: resets sentToday for every
 * mailbox in scope. v1 ships NO cron — this must be called explicitly
 * (no route wires it; documented here so the daily-cap semantics are
 * honest about their current reset story).
 */
export async function resetDailyCounters(
  input: WarmupSessionUser
): Promise<WarmupResult<{ reset: number }>> {
  const actor = await resolveActor(input);
  if (!actor.ok) return actor;
  const gate = assertWarmupAdmin(actor);
  if (!gate.ok) return gate;

  const result = await db.warmupMailbox.updateMany({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      sentToday: { gt: 0 },
    },
    data: { sentToday: 0 },
  });

  return { ok: true, reset: (result as { count: number }).count ?? 0 };
}
