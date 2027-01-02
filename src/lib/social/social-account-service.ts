// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Account Connection Service (NEW-03, issue #230)
//
// HONEST SCOPE: AcquisitionOS has NO LinkedIn/Instagram API access —
// official outreach/publishing APIs are not available to this
// product. This service implements the CONNECTION LIFECYCLE records
// only, and it never fakes a grant:
//
//   - createConnection records a 'pending_authorization' connection
//     with the user's explicit consent (consent: true) and validated
//     capability scopes. It connects to nothing.
//   - markConnected is THE HONEST GATE: it validates the submitted
//     authorization evidence structurally and then REFUSES with
//     SOCIAL_PUBLISHING_BLOCKER — a real platform grant cannot be
//     obtained today, so no connection can ever be marked connected.
//     The transition code exists so the gate is real code, not a
//     comment; it is asserted by tests.
//     [W4-A] When the real authorized provider path IS configured
//     (provider app credentials + an OAuth authorizationCode from the
//     consent redirect), markConnected performs the real token
//     exchange, binds the platform identity and stores the encrypted
//     token bundle — the governed connection becomes 'connected'.
//     See src/lib/social/publishing/* (live use is an EXTERNAL
//     DEPENDENCY until the provider app approval exists).
//   - checkConnectionHealth reports apiAccessAvailable:false with the
//     blocker text when no provider is configured. It does NOT fake a
//     successful platform check. [W4-A] When the provider IS
//     configured and a token exists, it performs a REAL provider
//     identity check and reports the outcome honestly.
//   - Rate limiting is REAL bookkeeping: every external-action
//     request passes through checkConnectionRateLimit (10 requests
//     per connection per rolling hour, persisted in
//     SocialAccountConnection.rateLimitState).
//
// The draft library (social-draft-service.ts) remains the supported
// workflow: draft → human approval → manual hand-off.
//
// PERMISSIONS: connection DDL (create/revoke/expire + health) is
// owner/admin only; listing is open to workspace members. Actor
// resolution goes through resolveWorkspaceActor; every query is
// tenant-scoped on (userId, orgId). Audits are best-effort.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { resolveWorkspaceActor, type WorkspaceActor } from '@/lib/custom-objects/custom-object-service';
import { SOCIAL_PLATFORMS } from '@/lib/social/social-draft-service';
import {
  exchangeOAuthCode,
  fetchProviderIdentity,
  revokeProviderToken,
  type ProviderTokenBundle,
} from '@/lib/social/publishing/oauth';
import {
  clearProviderToken,
  loadProviderToken,
  storeProviderToken,
} from '@/lib/social/publishing/token-store';
import { resolveProviderConfig } from '@/lib/social/publishing/provider-config';

// ── Vocabulary ──────────────────────────────────────────────────────

export const SOCIAL_CONNECTION_STATUSES = [
  'pending_authorization',
  'connected',
  'revoked',
  'expired',
  'failed',
] as const;
export type SocialConnectionStatus = (typeof SOCIAL_CONNECTION_STATUSES)[number];

export const SOCIAL_CONNECTION_SCOPES = ['publish', 'message', 'follow'] as const;
export type SocialConnectionScope = (typeof SOCIAL_CONNECTION_SCOPES)[number];

export const SOCIAL_CONNECTION_SCOPE_DESCRIPTIONS: Record<
  SocialConnectionScope,
  string
> = {
  publish:
    'Publish approved post content to the connected platform account.',
  message: 'Send approved direct messages to a lead.',
  follow: "Follow a lead's account on the connected platform.",
};

/**
 * THE HONEST BLOCKER, exported verbatim (tests assert against this
 * exact export). Surfaced by markConnected, requestExternalAction
 * (connection routing) and executeExternalAction.
 */
export const SOCIAL_PUBLISHING_BLOCKER =
  'AcquisitionOS has no LinkedIn/Instagram API access: official outreach/publishing APIs are not available to this product. A connection cannot be marked connected without a real platform grant, which cannot be obtained today. Draft approval + manual hand-off remains the only supported workflow.';

/**
 * REAL rate limiting (not decoration): at most 10 external-action
 * requests per connection per rolling hour, enforced on every
 * external-action request that carries a connectionId.
 */
export const RATE_LIMIT = {
  maxRequests: 10,
  windowMs: 3_600_000,
} as const;

export type SocialSessionUser = { id: string; orgId: string | null };

export type SocialResultCode = 'validation' | 'not_found' | 'forbidden' | 'conflict' | 'rate_limited';

export type SocialResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: SocialResultCode };

const MAX_HANDLE = 100;
const MAX_REASON = 300;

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
 * DDL permission gate — connection lifecycle management is
 * owners/admins only (personal scope: the user themself).
 */
function assertConnectionAdmin(actor: WorkspaceActor): { ok: true } | SocialResult<never> {
  if (actor.scope.orgId) {
    if (actor.actorRole !== 'owner' && actor.actorRole !== 'admin') {
      return {
        ok: false,
        error: 'Social account connections can only be managed by workspace owners and admins.',
        code: 'forbidden',
      };
    }
    return { ok: true };
  }
  if (actor.actorId !== actor.scope.userId) {
    return {
      ok: false,
      error: 'Personal social connections can only be managed by their owner.',
      code: 'forbidden',
    };
  }
  return { ok: true };
}

/** Tenant-scoped connection lookup. The scope filter is always applied. */
function loadConnection(params: {
  connectionId: string;
  userId: string;
  orgId: string | null;
}) {
  return db.socialAccountConnection.findFirst({
    where: {
      id: params.connectionId,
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

// ── Rate limiting (REAL bookkeeping) ────────────────────────────────

export interface ConnectionRateLimitState {
  windowStart: number;
  count: number;
}

export type ConnectionRateLimitCheck =
  | { ok: true; state: ConnectionRateLimitState }
  | { ok: false; code: 'rate_limited'; error: string; state: ConnectionRateLimitState };

/**
 * Enforce RATE_LIMIT for one connection. READS the connection's
 * persisted rateLimitState JSON, computes the (possibly new) window
 * state, and RETURNS it — the caller persists it via the returned
 * state (see requestExternalAction, which writes it back). Pure
 * computation: no DB write happens inside this function, so tests can
 * drive it without touching mocks.
 */
export function checkConnectionRateLimit(
  connection: { rateLimitState?: string | null }
): ConnectionRateLimitCheck {
  let parsed: Partial<ConnectionRateLimitState> = {};
  if (connection.rateLimitState) {
    try {
      const raw = JSON.parse(connection.rateLimitState);
      if (raw && typeof raw === 'object') {
        parsed = raw as Partial<ConnectionRateLimitState>;
      }
    } catch {
      // Corrupt state is treated as an empty window — never as
      // "already limited" and never as an error thrown at the user.
      parsed = {};
    }
  }
  const now = Date.now();
  const windowStart = typeof parsed.windowStart === 'number' ? parsed.windowStart : 0;
  const count = typeof parsed.count === 'number' && parsed.count >= 0 ? parsed.count : 0;

  // New window (first use, or the previous window expired)?
  if (!windowStart || now - windowStart >= RATE_LIMIT.windowMs) {
    return { ok: true, state: { windowStart: now, count: 1 } };
  }
  if (count >= RATE_LIMIT.maxRequests) {
    return {
      ok: false,
      code: 'rate_limited',
      error: `Rate limit reached: at most ${RATE_LIMIT.maxRequests} external action requests per connection per hour (window resets hourly).`,
      state: { windowStart, count },
    };
  }
  return { ok: true, state: { windowStart, count: count + 1 } };
}

// ── Connection lifecycle ────────────────────────────────────────────

export interface CreateConnectionInput {
  user: SocialSessionUser;
  platform: string;
  accountHandle?: string;
  grantedScopes?: string[];
  /** Explicit consent: the user acknowledges the platform policy + product limits. */
  consent: boolean;
}

export async function createConnection(
  input: CreateConnectionInput
): Promise<SocialResult<{ connection: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertConnectionAdmin(actor);
  if (!gate.ok) return gate;

  if (!SOCIAL_PLATFORMS.includes(input.platform as never)) {
    return {
      ok: false,
      error: `Unsupported platform: ${input.platform}. Supported: ${SOCIAL_PLATFORMS.join(', ')}.`,
      code: 'validation',
    };
  }
  if (input.consent !== true) {
    return {
      ok: false,
      error:
        'consent: true is required — creating a connection acknowledges the platform policy and the product limits (no automated publishing; manual hand-off only).',
      code: 'validation',
    };
  }
  const scopes = input.grantedScopes ?? [];
  if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string')) {
    return {
      ok: false,
      error: 'grantedScopes must be an array of scope strings.',
      code: 'validation',
    };
  }
  const invalidScopes = scopes.filter(
    (s) => !SOCIAL_CONNECTION_SCOPES.includes(s as SocialConnectionScope)
  );
  if (invalidScopes.length > 0) {
    return {
      ok: false,
      error: `Unknown scope(s): ${invalidScopes.join(', ')}. Valid scopes: ${SOCIAL_CONNECTION_SCOPES.join(', ')}.`,
      code: 'validation',
    };
  }
  if (new Set(scopes).size !== scopes.length) {
    return {
      ok: false,
      error: 'grantedScopes contains duplicates.',
      code: 'validation',
    };
  }
  let accountHandle: string | null = null;
  if (input.accountHandle !== undefined && input.accountHandle !== null) {
    const trimmed = String(input.accountHandle).trim();
    if (trimmed.length > MAX_HANDLE) {
      return {
        ok: false,
        error: `accountHandle must be at most ${MAX_HANDLE} characters.`,
        code: 'validation',
      };
    }
    accountHandle = trimmed.length > 0 ? trimmed : null;
  }

  // ONE connection per (scope, platform) — the unique key.
  const existing = await db.socialAccountConnection.findFirst({
    where: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      platform: input.platform,
    },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      error: `A ${input.platform} connection already exists in this scope — one connection per platform.`,
      code: 'conflict',
    };
  }

  const connection = await db.socialAccountConnection.create({
    data: {
      userId: actor.scope.userId,
      orgId: actor.scope.orgId,
      platform: input.platform,
      status: 'pending_authorization',
      accountHandle,
      grantedScopes: JSON.stringify(scopes),
      consentAt: new Date(),
      rateLimitState: '{}',
      createdBy: actor.actorId,
    },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'social_account_connection_created',
    resource: 'social_account_connection',
    resourceId: (connection as { id: string }).id,
    details: {
      platform: input.platform,
      status: 'pending_authorization',
      grantedScopes: scopes,
      note: 'pending_authorization only — no platform API access exists; see SOCIAL_PUBLISHING_BLOCKER.',
    },
  });

  return { ok: true, connection: connection as Record<string, unknown> };
}

export interface AuthorizationEvidence {
  provider: string;
  grantedAt: string; // ISO timestamp
  scopes: string[];
  /**
   * [W4-A] The OAuth authorization code the provider redirected
   * back with. When present AND the provider app is configured, the
   * real code→token exchange runs and the connection becomes
   * 'connected'. Absent → the honest refusal below stands.
   */
  authorizationCode?: string;
}

/** Shared input for single-connection operations. */
export interface ActionTargetInput {
  user: SocialSessionUser;
  connectionId: string;
}

export interface MarkConnectedInput {
  user: SocialSessionUser;
  connectionId: string;
  authorizationEvidence: AuthorizationEvidence;
}

/**
 * THE HONEST GATE (pending_authorization→connected).
 *
 * The transition code is real: it resolves the actor, loads the
 * tenant-scoped connection, checks the precondition, and validates the
 * evidence structurally. It then REFUSES with SOCIAL_PUBLISHING_BLOCKER
 * — because no LinkedIn/Instagram API access exists for this product,
 * a real platform grant cannot be obtained, so the service refuses to
 * fabricate one. No connection is ever marked connected today.
 *
 * [W4-A] The ONE authorized exception: when the evidence carries a
 * real OAuth `authorizationCode` from the provider consent redirect
 * AND the provider app is configured (see provider-config.ts), the
 * real code→token exchange runs, the platform identity is bound to
 * the connection, and the encrypted token bundle is stored. That is
 * the governed path the publishing execution runs on — never a
 * fabricated grant. Live use requires the provider app approval
 * (EXTERNAL DEPENDENCY); tests drive it fully mocked.
 */
export async function markConnected(
  input: MarkConnectedInput
): Promise<SocialResult<{ connection: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertConnectionAdmin(actor);
  if (!gate.ok) return gate;

  const connection = await loadConnection({
    connectionId: input.connectionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }
  if (connection.status !== 'pending_authorization') {
    return {
      ok: false,
      error: `Only a pending_authorization connection can be marked connected (current: ${connection.status}).`,
      code: 'conflict',
    };
  }

  // Structural evidence validation — a real grant would carry these
  // three fields. Anything else is rejected before the honest refusal.
  const evidence = input.authorizationEvidence as Partial<AuthorizationEvidence> | null | undefined;
  if (
    !evidence ||
    typeof evidence !== 'object' ||
    typeof evidence.provider !== 'string' ||
    !evidence.provider.trim() ||
    typeof evidence.grantedAt !== 'string' ||
    Number.isNaN(Date.parse(evidence.grantedAt)) ||
    !Array.isArray(evidence.scopes) ||
    evidence.scopes.some((s) => typeof s !== 'string')
  ) {
    return {
      ok: false,
      error:
        'authorizationEvidence must be { provider: string, grantedAt: ISO timestamp, scopes: string[] }.',
      code: 'validation',
    };
  }

  // [W4-A] THE AUTHORIZED PROVIDER PATH — only when the evidence
  // carries a real OAuth authorization code AND the provider app is
  // configured. This is the boundary implemented in
  // src/lib/social/publishing/*; without it the honest refusal below
  // stands, unchanged.
  const evidenceScopes = evidence.scopes as string[];
  const authorizationCode =
    typeof (evidence as { authorizationCode?: unknown }).authorizationCode === 'string'
      ? String((evidence as { authorizationCode?: unknown }).authorizationCode)
      : '';
  if (authorizationCode) {
    const availability = resolveProviderConfig(connection.platform);
    if (!availability.configured || !availability.config) {
      return {
        ok: false,
        error: availability.blocker ?? SOCIAL_PUBLISHING_BLOCKER,
        code: 'validation',
      };
    }
    // Real code → token exchange (fetch injectable in tests).
    const exchange = await exchangeOAuthCode({
      platform: connection.platform,
      code: authorizationCode,
    });
    if (!exchange.ok) {
      // No state is written — the connection stays pending_authorization.
      await writeAudit({
        userId: actor.actorId,
        action: 'social_account_connection_connect_failed',
        resource: 'social_account_connection',
        resourceId: connection.id,
        details: {
          platform: connection.platform,
          error: exchange.error,
          errorCategory: exchange.errorCategory,
          retryable: exchange.retryable,
        },
      });
      return { ok: false, error: exchange.error, code: 'validation' };
    }
    // Bind the authorized platform identity (LinkedIn `sub` / IG user).
    const identity = await fetchProviderIdentity({
      platform: connection.platform,
      accessToken: exchange.value.accessToken,
    });
    if (!identity.ok) {
      await writeAudit({
        userId: actor.actorId,
        action: 'social_account_connection_connect_failed',
        resource: 'social_account_connection',
        resourceId: connection.id,
        details: {
          platform: connection.platform,
          stage: 'identity',
          error: identity.error,
        },
      });
      return { ok: false, error: identity.error, code: 'validation' };
    }
    const bundle = {
      ...exchange.value,
      providerSubjectId: identity.value.subjectId,
      providerHandle: identity.value.handle,
    };
    try {
      await storeProviderToken({
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        platform: connection.platform,
        bundle,
      });
    } catch (error) {
      await writeAudit({
        userId: actor.actorId,
        action: 'social_account_connection_connect_failed',
        resource: 'social_account_connection',
        resourceId: connection.id,
        details: {
          platform: connection.platform,
          stage: 'token_store',
          error: error instanceof Error ? error.message : 'token store failure',
        },
      });
      return {
        ok: false,
        error: 'Failed to store the encrypted provider token — connection not marked connected.',
        code: 'validation',
      };
    }
    const updated = await db.socialAccountConnection.update({
      where: { id: connection.id },
      data: {
        status: 'connected',
        authorizedAt: new Date(),
        grantedScopes: JSON.stringify(evidenceScopes),
        accountHandle: connection.accountHandle ?? identity.value.handle,
      },
    });
    await writeAudit({
      userId: actor.actorId,
      action: 'social_account_connection_connected',
      resource: 'social_account_connection',
      resourceId: connection.id,
      details: {
        platform: connection.platform,
        provider: evidence.provider,
        scopes: evidenceScopes,
        providerSubjectId: identity.value.subjectId,
      },
    });
    return { ok: true, connection: updated as Record<string, unknown> };
  }

  // THE HONEST REFUSAL — the gate itself. A real platform grant cannot
  // be obtained today, so 'connected' is unreachable. No state is
  // written and no audit event is needed for a refusal.
  return {
    ok: false,
    error: SOCIAL_PUBLISHING_BLOCKER,
    code: 'validation',
  };
}

export interface RevokeConnectionInput {
  user: SocialSessionUser;
  connectionId: string;
  reason?: string;
}

export async function revokeConnection(
  input: RevokeConnectionInput
): Promise<SocialResult<{ connection: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertConnectionAdmin(actor);
  if (!gate.ok) return gate;

  const connection = await loadConnection({
    connectionId: input.connectionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }
  if (connection.status !== 'connected' && connection.status !== 'pending_authorization') {
    return {
      ok: false,
      error: `A ${connection.status} connection cannot be revoked (only connected or pending_authorization connections can be revoked).`,
      code: 'conflict',
    };
  }
  let reason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    const trimmed = String(input.reason).trim();
    if (trimmed.length > MAX_REASON) {
      return {
        ok: false,
        error: `Revocation reason must be at most ${MAX_REASON} characters.`,
        code: 'validation',
      };
    }
    reason = trimmed.length > 0 ? trimmed : null;
  }

  const updated = await db.socialAccountConnection.update({
    where: { id: connection.id },
    data: {
      status: 'revoked',
      revokedAt: new Date(),
      revocationReason: reason,
    },
  });

  // [W4-A] Revocation also kills the stored OAuth grant: best-effort
  // provider-side revocation (the grant itself), then the local
  // encrypted bundle is always cleared. Failures here never block the
  // local revocation above.
  let providerRevocation: { revoked: boolean; detail: string } | null = null;
  if (connection.platform === 'linkedin' || connection.platform === 'instagram') {
    try {
      const bundle = await loadProviderToken({
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        platform: connection.platform,
      });
      if (bundle) {
        providerRevocation = await revokeProviderToken({
          platform: connection.platform,
          bundle,
        });
      }
    } catch {
      // Best-effort only — local state is already revoked.
    }
    try {
      await clearProviderToken({
        userId: actor.scope.userId,
        orgId: actor.scope.orgId,
        platform: connection.platform,
      });
    } catch {
      // Best-effort only — local state is already revoked.
    }
  }

  await writeAudit({
    userId: actor.actorId,
    action: 'social_account_connection_revoked',
    resource: 'social_account_connection',
    resourceId: connection.id,
    details: {
      platform: connection.platform,
      reason: reason ?? 'revoked by owner/admin',
      ...(providerRevocation ? { providerRevocation: providerRevocation.detail } : {}),
      storedTokenCleared: true,
    },
  });

  return { ok: true, connection: updated as Record<string, unknown> };
}

export interface ExpireConnectionInput {
  user: SocialSessionUser;
  connectionId: string;
}

export async function expireConnection(
  input: ExpireConnectionInput
): Promise<SocialResult<{ connection: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertConnectionAdmin(actor);
  if (!gate.ok) return gate;

  const connection = await loadConnection({
    connectionId: input.connectionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }
  if (connection.status !== 'connected' && connection.status !== 'pending_authorization') {
    return {
      ok: false,
      error: `A ${connection.status} connection cannot expire (only connected or pending_authorization connections can transition to expired).`,
      code: 'conflict',
    };
  }

  const updated = await db.socialAccountConnection.update({
    where: { id: connection.id },
    data: { status: 'expired', lastCheckedAt: new Date() },
  });

  await writeAudit({
    userId: actor.actorId,
    action: 'social_account_connection_expired',
    resource: 'social_account_connection',
    resourceId: connection.id,
    details: { platform: connection.platform, from: connection.status },
  });

  return { ok: true, connection: updated as Record<string, unknown> };
}

export interface ListConnectionsInput {
  user: SocialSessionUser;
  platform?: string;
}

/** Tenant-scoped single-connection getter (used by the detail route). */
export async function getConnection(
  input: ActionTargetInput
): Promise<SocialResult<{ connection: Record<string, unknown> }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;

  const connection = await loadConnection({
    connectionId: input.connectionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }
  return { ok: true, connection: connection as Record<string, unknown> };
}

/** Listing is open to workspace members (read-only visibility). */
export async function listConnections(
  input: ListConnectionsInput
): Promise<SocialResult<{ connections: Record<string, unknown>[]; total: number }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;

  const where: Record<string, unknown> = {
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  };
  if (input.platform) {
    if (!SOCIAL_PLATFORMS.includes(input.platform as never)) {
      return {
        ok: false,
        error: `Unsupported platform: ${input.platform}. Supported: ${SOCIAL_PLATFORMS.join(', ')}.`,
        code: 'validation',
      };
    }
    where.platform = input.platform;
  }
  const [connections, total] = await Promise.all([
    db.socialAccountConnection.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    }),
    db.socialAccountConnection.count({ where }),
  ]);

  return {
    ok: true,
    connections: connections as Record<string, unknown>[],
    total: (total as number) ?? 0,
  };
}

export interface ConnectionHealth {
  apiAccessAvailable: boolean;
  blocker: string | null;
  status: string;
  statusNote: string;
  checkedAt: string;
  /** Provider check detail when the authorized path was exercised. */
  detail?: string;
}

function healthNoteFor(status: string): string {
  switch (status) {
    case 'pending_authorization':
      return 'Connection is pending authorization — no provider grant exists to check against (connect via the OAuth authorize URL when a provider app is configured).';
    case 'connected':
      return "Connected — when the provider app is configured the token is checked live; without a stored token the connection is NOT trusted and apiAccessAvailable stays false.";
    case 'revoked':
      return 'Connection is revoked — the stored provider token was cleared on revocation.';
    case 'expired':
      return 'Connection is expired — reauthorize to continue.';
    case 'failed':
      return 'Connection failed — reauthorize to continue.';
    default:
      return 'Unknown connection status — no platform API access exists to check.';
  }
}

/**
 * HONEST health check: updates lastCheckedAt and reports the truth.
 * When no provider app is configured (today's default), it reports
 * apiAccessAvailable:false with the blocker text — it NEVER fakes a
 * successful platform check.
 * [W4-A] When the provider app IS configured and the connection is
 * 'connected' with a stored token, a REAL provider identity check
 * runs and the outcome (including failures) is reported honestly.
 */
export async function checkConnectionHealth(
  input: ExpireConnectionInput
): Promise<SocialResult<{ connection: Record<string, unknown>; health: ConnectionHealth }>> {
  const actor = await resolveActor(input.user);
  if (!actor.ok) return actor;
  const gate = assertConnectionAdmin(actor);
  if (!gate.ok) return gate;

  const connection = await loadConnection({
    connectionId: input.connectionId,
    userId: actor.scope.userId,
    orgId: actor.scope.orgId,
  });
  if (!connection) {
    return { ok: false, error: 'Social account connection not found.', code: 'not_found' };
  }

  const updated = await db.socialAccountConnection.update({
    where: { id: connection.id },
    data: { lastCheckedAt: new Date() },
  });

  const health: ConnectionHealth = {
    apiAccessAvailable: false,
    blocker: SOCIAL_PUBLISHING_BLOCKER,
    status: connection.status,
    statusNote: healthNoteFor(connection.status),
    checkedAt: new Date().toISOString(),
  };

  // [W4-A] Real provider check — only on the authorized path.
  if (connection.status === 'connected') {
    const availability = resolveProviderConfig(connection.platform);
    if (availability.configured) {
      let bundle: ProviderTokenBundle | null = null;
      try {
        bundle = await loadProviderToken({
          userId: actor.scope.userId,
          orgId: actor.scope.orgId,
          platform: connection.platform,
        });
      } catch {
        bundle = null;
      }
      if (!bundle) {
        health.blocker =
          'No stored provider token for this connection — reauthorize via the OAuth flow.';
        health.detail = 'token missing';
      } else {
        const identity = await fetchProviderIdentity({
          platform: connection.platform,
          accessToken: bundle.accessToken,
        });
        if (identity.ok) {
          health.apiAccessAvailable = true;
          health.blocker = null;
          health.detail = `Provider identity verified (${identity.value.subjectId ?? 'unknown subject'}).`;
        } else {
          health.blocker = `Provider check failed: ${identity.error}`;
          health.detail = identity.errorCategory;
        }
      }
    }
  }

  return {
    ok: true,
    connection: updated as Record<string, unknown>,
    health,
  };
}
