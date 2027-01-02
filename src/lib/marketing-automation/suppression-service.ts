// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Suppression List Service (NEW-11 S4, issue #256)
//
// Workspace-level suppression list, evaluated by the campaign engine
// BEFORE any step executes: a suppressed contactRef exits the
// membership with exitReason 'suppressed' and NO step runs.
//
// - contactRef is normalized (trim + lowercase) and must be either an
//   EMAIL-SHAPED string or an opaque token (no whitespace/quotes) —
//   the shape restriction also keeps the frequency-cap service's
//   details-contains matching injection-safe.
// - DDL (add/remove/list) is OWNER/ADMIN-ONLY; the engine's read-side
//   (isSuppressed) is internal.
// - addSuppressionEntry has UPSERT semantics: re-adding an existing
//   contactRef returns ok with alreadySuppressed: true (no error).
// - Audit action: suppression_list_updated (contactRef appears only
//   as itself — it IS the key, nothing more is logged).
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Vocabulary ──────────────────────────────────────────────────────

export type SuppressionResultCode =
  | 'validation'
  | 'not_found'
  | 'forbidden'
  | 'invalid_input';

export type SuppressionResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: SuppressionResultCode };

/** Bounded page size for the suppression list browser. */
export const MAX_SUPPRESSION_PAGE = 100;
export const DEFAULT_SUPPRESSION_PAGE = 20;
/** Max length of a contactRef / reason. */
export const MAX_CONTACT_REF_LENGTH = 200;
export const MAX_SUPPRESSION_REASON_LENGTH = 200;

/**
 * Email-shaped contactRefs (a strict subset of RFC shapes: no quotes,
 * no whitespace) — safe to embed in JSON details-contains matching.
 */
export const SAFE_EMAIL_REGEX = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z0-9-]+$/;
/** Opaque tokens: non-empty, no whitespace/quotes, 1-200 chars. */
export const OPAQUE_TOKEN_REGEX = /^[a-z0-9][a-z0-9._:-]{0,199}$/;

// ── Types ───────────────────────────────────────────────────────────

export interface SuppressionScopeInput {
  /** Workspace scope owner id. */
  userId: string;
  orgId?: string | null;
  actorId: string;
  actorRole: string;
}

export interface AddSuppressionInput extends SuppressionScopeInput {
  contactRef: string;
  reason: string;
}

export interface RemoveSuppressionInput extends SuppressionScopeInput {
  entryId: string;
}

export interface ListSuppressionInput extends SuppressionScopeInput {
  limit?: number | string;
  offset?: number | string;
}

// ── Helpers ─────────────────────────────────────────────────────────

function assertSuppressionAdmin(input: SuppressionScopeInput): {
  ok: true;
} | { ok: false; error: string; code: 'forbidden' } {
  if (input.orgId) {
    if (input.actorRole !== 'owner' && input.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'The suppression list can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  // Personal scope: resolveWorkspaceActor always yields the owner.
  if (input.actorId !== input.userId) {
    return {
      ok: false,
      error: 'Personal suppression lists can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/**
 * Normalize + validate a contactRef: trim, lowercase, then either an
 * email-shaped string (if it contains '@') or an opaque token.
 */
export function normalizeContactRef(raw: unknown): { ok: true; contactRef: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'contactRef must be a string.' };
  }
  const ref = raw.trim().toLowerCase();
  if (ref.length === 0) {
    return { ok: false, error: 'contactRef must not be blank.' };
  }
  if (ref.length > MAX_CONTACT_REF_LENGTH) {
    return { ok: false, error: `contactRef must be at most ${MAX_CONTACT_REF_LENGTH} characters.` };
  }
  const emailShaped = ref.includes('@');
  if (emailShaped && !SAFE_EMAIL_REGEX.test(ref)) {
    return { ok: false, error: 'contactRef with an "@" must be a valid email address.' };
  }
  if (!emailShaped && !OPAQUE_TOKEN_REGEX.test(ref)) {
    return {
      ok: false,
      error:
        'contactRef must be an email address or an opaque token (letters, digits, dot, underscore, colon or hyphen).',
    };
  }
  return { ok: true, contactRef: ref };
}

function writeAudit(entry: {
  userId: string;
  action: string;
  resource: string;
  resourceId?: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  // Best-effort audit (house convention: failures never block).
  return db.auditLog
    .create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    })
    .then(
      () => undefined,
      () => undefined
    );
}

function clampLimit(limit: unknown): number {
  const parsed = typeof limit === 'number' ? limit : Number(limit);
  if (!Number.isFinite(parsed)) return DEFAULT_SUPPRESSION_PAGE;
  return Math.min(MAX_SUPPRESSION_PAGE, Math.max(1, Math.floor(parsed)));
}

function clampOffset(offset: unknown): number {
  const parsed = typeof offset === 'number' ? offset : Number(offset);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

// ── Entry lifecycle ─────────────────────────────────────────────────

export async function addSuppressionEntry(
  input: AddSuppressionInput
): Promise<SuppressionResult<{ entry: Record<string, unknown>; alreadySuppressed: boolean }>> {
  const gate = assertSuppressionAdmin(input);
  if (!gate.ok) return gate;

  const ref = normalizeContactRef(input.contactRef);
  if (!ref.ok) return { ok: false, error: ref.error, code: 'validation' };

  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (reason.length < 1 || reason.length > MAX_SUPPRESSION_REASON_LENGTH) {
    return {
      ok: false,
      error: `reason must be 1-${MAX_SUPPRESSION_REASON_LENGTH} characters.`,
      code: 'validation',
    };
  }

  const where = { userId: input.userId, orgId: input.orgId ?? null, contactRef: ref.contactRef };
  const existing = await db.suppressionEntry.findFirst({ where });
  if (existing) {
    // Upsert semantics: already suppressed is OK (idempotent add).
    return { ok: true, entry: existing as Record<string, unknown>, alreadySuppressed: true };
  }

  const entry = await db.suppressionEntry.create({
    data: {
      userId: input.userId,
      orgId: input.orgId ?? null,
      contactRef: ref.contactRef,
      reason,
      createdBy: input.actorId,
    },
  });

  await writeAudit({
    userId: input.actorId,
    action: 'suppression_list_updated',
    resource: 'suppression_entry',
    resourceId: (entry as { id: string }).id,
    details: { change: 'added', contactRef: ref.contactRef, orgId: input.orgId ?? null },
  });

  return { ok: true, entry: entry as Record<string, unknown>, alreadySuppressed: false };
}

export async function removeSuppressionEntry(
  input: RemoveSuppressionInput
): Promise<SuppressionResult<{ removed: true; contactRef: string }>> {
  const gate = assertSuppressionAdmin(input);
  if (!gate.ok) return gate;

  const existing = await db.suppressionEntry.findFirst({
    where: { id: input.entryId, userId: input.userId, orgId: input.orgId ?? null },
  });
  if (!existing) {
    return { ok: false, error: 'Suppression entry not found in this workspace.', code: 'not_found' };
  }

  await db.suppressionEntry.delete({ where: { id: (existing as { id: string }).id } });

  await writeAudit({
    userId: input.actorId,
    action: 'suppression_list_updated',
    resource: 'suppression_entry',
    resourceId: (existing as { id: string }).id,
    details: {
      change: 'removed',
      contactRef: (existing as { contactRef: string }).contactRef,
      orgId: input.orgId ?? null,
    },
  });

  return { ok: true, removed: true, contactRef: (existing as { contactRef: string }).contactRef };
}

export async function listSuppressionEntries(
  input: ListSuppressionInput
): Promise<SuppressionResult<{ entries: Record<string, unknown>[]; total: number; limit: number; offset: number }>> {
  const gate = assertSuppressionAdmin(input);
  if (!gate.ok) return gate;

  const limit = clampLimit(input.limit);
  const offset = clampOffset(input.offset);
  const where = { userId: input.userId, orgId: input.orgId ?? null };

  const [entries, total] = await Promise.all([
    db.suppressionEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    }),
    db.suppressionEntry.count({ where }),
  ]);

  return { ok: true, entries: entries as Record<string, unknown>[], total, limit, offset };
}

// ── Engine read-side ─────────────────────────────────────────────────

/**
 * Is this contactRef suppressed in the given workspace scope?
 * The input ref is normalized (trim + lowercase) before lookup.
 */
export async function isSuppressed(
  scope: { userId: string; orgId?: string | null },
  contactRef: string
): Promise<boolean> {
  if (typeof contactRef !== 'string' || contactRef.trim() === '') return false;
  const ref = contactRef.trim().toLowerCase();
  const entry = await db.suppressionEntry.findFirst({
    where: { userId: scope.userId, orgId: scope.orgId ?? null, contactRef: ref },
    select: { id: true },
  });
  return entry !== null;
}
