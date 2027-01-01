// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Budget + Managed-Inference Governance
// (Mandate 5.3 provider budgets / 5.5 managed-AI inference spending)
//
// This is the central AI-side budget control plane, enforced at the
// canonical execution boundary (`executeAICompletion`) BEFORE any
// billable provider call. It is intentionally SEPARATE from
// product-action credits: credits meter product features, while this
// module meters AI provider CALLS the platform funds or a workspace
// governs. The two are NOT interchangeable and no code may treat a
// credit balance as a dollar spend limit.
//
// HONESTY RULE (binding):
//   - The enforced unit is a COUNTED PROVIDER CALL (request), never a
//     fabricated USD amount. Providers do not report per-request USD
//     cost, so no dollar figure is invented here; spend surfaces that
//     need USD must report it as UNAVAILABLE (see ai-cost-tracker).
//
// ENFORCEMENT MODEL
//   1. Workspace (org) per-AI-provider governance — ProviderBudgetConfig
//      rows keyed by real AI provider names ('z-ai', 'openai', …):
//      `enabled` kill-switch + `monthlyLimit` request ceiling, counted
//      from ProviderUsageEvent attribution rows. Applies to BYOK and
//      platform-funded calls alike (which providers may be USED in the
//      workspace is governance, independent of whose key pays).
//      No row → provider allowed, unlimited (legacy default).
//
//   2. Managed-inference budget — DISTINCT provider key 'managed-ai'
//      in ProviderBudgetConfig. This is the workspace's explicit
//      opt-in to platform-funded inference spend:
//        • DEFAULT OFF: a workspace with no 'managed-ai' row has NOT
//          opted in — platform-funded (managed/platform credential
//          source) AI calls fail closed with an actionable error.
//          Users can still run BYOK calls.
//        • `enabled=false` → managed inference disabled for the org.
//        • `monthlyLimit` (request count) → enforced with an ATOMIC
//          slot reservation (see reserveManagedAICallSlot): concurrent
//          requests can never exceed the hard limit and retries re-
//          check on every attempt (no bypass).
//      Personal (org-less) users are governed by platform defaults:
//      env MANAGED_AI_ENABLED ('true' by default — the platform keeps
//      the legacy behavior for personal accounts) and
//      MANAGED_AI_MONTHLY_LIMIT (request ceiling; unset = unlimited).
//
//   3. Approved provider/model for managed spend — when managed
//      governance is established, only the approved managed provider
//      (z-ai gateway by default; env MANAGED_AI_APPROVED_PROVIDERS to
//      extend) and approved models (env MANAGED_AI_APPROVED_MODELS,
//      default glm family) may be used with platform funds.
//
// FAIL-CLOSED RULES
//   - Once governance is established (workspace row exists / platform
//     env limit set), any error while reading budget state blocks the
//     call (AI_BUDGET_CHECK_FAILED). A provider call must NOT proceed
//     past an unreadable hard limit.
//   - Budget exhaustion blocks the call; retries of the same provider
//     do not re-attempt past an exhausted budget (the boundary treats
//     budget blocks as deterministic, non-retryable).
//
// KNOWN LIMITATION (documented, not hidden): when the caller's org
// membership cannot be read (DB error), the call is treated as a
// personal account governed by platform defaults. The consent gate in
// executeAICompletion already fails closed on DB unavailability before
// this point, so org-governance bypass via a total DB outage is not
// reachable; a partial read failure is mitigated by that ordering.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ─── Constants ────────────────────────────────────────────────────────

/** ProviderBudgetConfig provider key for the workspace managed-AI budget. */
export const MANAGED_AI_BUDGET_PROVIDER = 'managed-ai';

/** The default (and, by default, only) approved managed inference provider. */
export const MANAGED_AI_DEFAULT_PROVIDER = 'z-ai';

/** Real AI providers that can carry a workspace budget row. */
export const AI_BUDGET_PROVIDERS = [
  'z-ai',
  'openai',
  'anthropic',
  'openrouter',
  'gemini',
  'deepseek',
  'local',
] as const;

export type AIBudgetProvider = (typeof AI_BUDGET_PROVIDERS)[number];

export function isAIBudgetProvider(provider: string): boolean {
  return (AI_BUDGET_PROVIDERS as readonly string[]).includes(provider);
}

/** Machine-readable failure codes surfaced by the execution boundary. */
export const AI_BUDGET_ERROR_CODES = {
  PROVIDER_DISABLED: 'AI_PROVIDER_DISABLED',
  PROVIDER_BUDGET_EXCEEDED: 'AI_PROVIDER_BUDGET_EXCEEDED',
  MANAGED_NOT_OPTED_IN: 'AI_MANAGED_NOT_OPTED_IN',
  MANAGED_DISABLED: 'AI_MANAGED_DISABLED',
  MANAGED_PROVIDER_NOT_APPROVED: 'AI_MANAGED_PROVIDER_NOT_APPROVED',
  MANAGED_MODEL_NOT_APPROVED: 'AI_MANAGED_MODEL_NOT_APPROVED',
  MANAGED_BUDGET_EXCEEDED: 'AI_MANAGED_BUDGET_EXCEEDED',
  BUDGET_CHECK_FAILED: 'AI_BUDGET_CHECK_FAILED',
} as const;

export type AIBudgetErrorCode = (typeof AI_BUDGET_ERROR_CODES)[keyof typeof AI_BUDGET_ERROR_CODES];

export type AICredentialFunding = 'byok' | 'managed' | 'platform' | 'unknown';

export type AIBudgetDecision =
  | { allowed: true; limitBasis: 'workspace' | 'platform-env' | 'unconfigured'; remaining: number | null }
  | { allowed: false; code: AIBudgetErrorCode; message: string };

// ─── Helpers ───────────────────────────────────────────────────────────

function monthStartUtc(now: Date = new Date()): Date {
  const d = new Date(now);
  d.setUTCDate(1);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

function monthKey(now: Date = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function envList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function approvedManagedProviders(): string[] {
  const configured = envList('MANAGED_AI_APPROVED_PROVIDERS');
  return configured.length > 0 ? configured : [MANAGED_AI_DEFAULT_PROVIDER];
}

function approvedManagedModels(): string[] {
  const configured = envList('MANAGED_AI_APPROVED_MODELS');
  if (configured.length > 0) return configured;
  const models = new Set<string>(['glm-4.6', 'glm-4-plus']);
  const zaiModel = process.env.ZAI_MODEL?.trim().toLowerCase();
  if (zaiModel) models.add(zaiModel);
  return [...models];
}

/** Personal (org-less) managed inference defaults from the platform env. */
function platformManagedDefaults(): { enabled: boolean; monthlyLimit: number | null } {
  const enabled = (process.env.MANAGED_AI_ENABLED || 'true').trim().toLowerCase() !== 'false';
  const rawLimit = process.env.MANAGED_AI_MONTHLY_LIMIT?.trim();
  let monthlyLimit: number | null = null;
  if (rawLimit) {
    const parsed = parseInt(rawLimit, 10);
    if (Number.isFinite(parsed) && parsed >= 0) monthlyLimit = parsed;
  }
  return { enabled, monthlyLimit };
}

function isUniqueConstraintError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (code === 'P2002') return true;
    if (typeof message === 'string' && /unique constraint/i.test(message)) return true;
  }
  return false;
}

// ─── Org resolution ───────────────────────────────────────────────────

/**
 * Resolve the user's primary workspace for AI budget governance (their
 * oldest active membership). Errors resolve to null (personal account)
 * — see the KNOWN LIMITATION note in the header.
 */
export async function resolveUserPrimaryOrgId(userId: string): Promise<string | null> {
  try {
    const membership = await db.orgMember.findFirst({
      where: { userId, status: 'active' },
      orderBy: { joinedAt: 'asc' },
      select: { orgId: true },
    });
    return membership?.orgId ?? null;
  } catch {
    return null;
  }
}

// ─── Usage counting ───────────────────────────────────────────────────

/** Count this month's AI provider usage events for an org (attribution rows). */
export async function countMonthProviderUsage(params: {
  orgId: string;
  provider: string;
  now?: Date;
}): Promise<number> {
  try {
    return await db.providerUsageEvent.count({
      where: {
        orgId: params.orgId,
        provider: params.provider,
        createdAt: { gte: monthStartUtc(params.now) },
      },
    });
  } catch {
    return -1; // signal "cannot establish" — callers fail closed
  }
}

/** Count this month's managed-AI reservation slots for a scope (org or user). */
export async function countMonthManagedReservations(params: {
  orgId?: string | null;
  userId: string;
  now?: Date;
}): Promise<number> {
  try {
    return await db.providerUsageEvent.count({
      where: {
        provider: MANAGED_AI_BUDGET_PROVIDER,
        ...(params.orgId
          ? { orgId: params.orgId }
          : { userId: params.userId }),
        createdAt: { gte: monthStartUtc(params.now) },
      },
    });
  } catch {
    return -1;
  }
}

// ─── Managed budget reservation (atomic) ──────────────────────────────

/**
 * ATOMIC reservation of one managed-inference budget slot.
 *
 * Slots are rows in ProviderUsageEvent keyed
 *   requestId = `mai-resv:<scope>:<monthKey>:<slot>`
 * The UNIQUE index on requestId makes slot-taking atomic: two
 * concurrent calls racing for the same slot — only one insert wins.
 * A caller that finds slots 0..limit-1 all taken is over the hard
 * limit. Retries are not special: every provider ATTEMPT must win its
 * own slot before dispatch, so a retry cannot bypass an exhausted
 * budget.
 *
 * Reservation rows double as the managed spend ledger (provider
 * 'managed-ai'); they never carry credential values.
 */
export async function reserveManagedAICallSlot(params: {
  userId: string;
  orgId?: string | null;
  action: string;
  aiProvider: string;
  model?: string | null;
  attempt: number;
  monthlyLimit: number;
  now?: Date;
}): Promise<{ reserved: true; slot: number } | { reserved: false; reason: 'exhausted' | 'error'; error?: unknown }> {
  const now = params.now ?? new Date();
  const key = monthKey(now);
  const scope = params.orgId ?? `u:${params.userId}`;
  const base = `${MANAGED_AI_BUDGET_PROVIDER}-resv:${scope}:${key}`;

  // Start probing at the number of reservations already taken this
  // month; concurrent winners bump us forward on unique-violation.
  let slot = Math.max(0, await countMonthManagedReservations({
    orgId: params.orgId,
    userId: params.userId,
    now,
  }));
  if (slot < 0) return { reserved: false, reason: 'error' };

  let lastError: unknown;
  while (slot < params.monthlyLimit) {
    try {
      await db.providerUsageEvent.create({
        data: {
          requestId: `${base}:${slot}`,
          userId: params.userId,
          orgId: params.orgId ?? null,
          provider: MANAGED_AI_BUDGET_PROVIDER,
          operation: String(params.action).slice(0, 120),
          units: 1,
          creditCost: 0,
          success: true,
          detail: JSON.stringify({
            reservation: true,
            aiProvider: params.aiProvider,
            model: params.model ?? null,
            attempt: params.attempt,
          }).slice(0, 500),
        },
      });
      return { reserved: true, slot };
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        // Slot already taken by a concurrent request — probe the next.
        slot += 1;
        continue;
      }
      lastError = error;
      break;
    }
  }
  return slot >= params.monthlyLimit
    ? { reserved: false, reason: 'exhausted' }
    : { reserved: false, reason: 'error', error: lastError };
}

// ─── Budget status surface ────────────────────────────────────────────

export interface ManagedAIBudgetStatus {
  /** Explicit opt-in state. Workspaces: a 'managed-ai' row must exist. */
  optedIn: boolean;
  enabled: boolean;
  /** Max managed AI requests per calendar month (null = unlimited). */
  monthlyLimit: number | null;
  usedThisMonth: number;
  remaining: number | null;
  /** Where the enforced limit comes from. */
  limitBasis: 'workspace' | 'platform-env' | 'unconfigured';
  /** Honest spend unit — USD cost is NOT measurable today. */
  unit: 'managed-ai-requests';
  /** Provider-reported USD cost is not available for AI calls. */
  costMeasurementAvailable: false;
  costBasis: 'request-count (provider USD cost not reported)';
}

/**
 * Read the managed-inference budget status for a user (their workspace
 * when the user belongs to one, else platform env defaults). This is
 * the canonical "budget status surface" payload — it reports counted
 * requests, never an invented dollar amount.
 */
export async function getManagedAIBudgetStatus(params: {
  userId: string;
  orgId?: string | null;
  now?: Date;
}): Promise<ManagedAIBudgetStatus> {
  const now = params.now ?? new Date();
  const orgId = params.orgId !== undefined ? params.orgId : await resolveUserPrimaryOrgId(params.userId);

  let enabled: boolean;
  let monthlyLimit: number | null;
  let limitBasis: ManagedAIBudgetStatus['limitBasis'];
  let optedIn: boolean;

  if (orgId) {
    const row = await db.providerBudgetConfig.findUnique({
      where: { orgId_provider: { orgId, provider: MANAGED_AI_BUDGET_PROVIDER } },
    });
    optedIn = Boolean(row);
    enabled = row ? row.enabled : false;
    monthlyLimit = row ? row.monthlyLimit : null;
    limitBasis = row ? 'workspace' : 'unconfigured';
  } else {
    const defaults = platformManagedDefaults();
    // A personal account is "opted in" to managed inference only when
    // the platform has established governance (a limit or an explicit
    // switch); the ungoverned legacy default is reported honestly as
    // unconfigured, not as an opted-in budget.
    optedIn = defaults.monthlyLimit != null || process.env.MANAGED_AI_ENABLED?.trim().toLowerCase() === 'false';
    enabled = defaults.enabled;
    monthlyLimit = defaults.monthlyLimit;
    limitBasis = monthlyLimit != null || !enabled ? 'platform-env' : 'unconfigured';
  }

  const usedThisMonth = Math.max(0, await countMonthManagedReservations({ orgId, userId: params.userId, now }));

  return {
    optedIn,
    enabled,
    monthlyLimit,
    usedThisMonth,
    remaining: monthlyLimit != null ? Math.max(0, monthlyLimit - usedThisMonth) : null,
    limitBasis,
    unit: 'managed-ai-requests',
    costMeasurementAvailable: false,
    costBasis: 'request-count (provider USD cost not reported)',
  };
}

// ─── Pre-call gate ────────────────────────────────────────────────────

export interface AICallBudgetParams {
  userId: string;
  orgId?: string | null;
  provider: string;
  model?: string | null;
  /** Funding source of the call — BYOK spend is user-funded. */
  credentialSource: AICredentialFunding;
  action: string;
  /** 1-based provider attempt (retries re-check — no bypass). */
  attempt: number;
}

/**
 * THE pre-call AI budget gate. Must run immediately before every
 * billable provider attempt (inside the retry loop, after credential
 * resolution). Fail-closed: an established budget whose state cannot be
 * read blocks the call.
 */
export async function assertAICallAllowed(params: AICallBudgetParams): Promise<AIBudgetDecision> {
  const orgId = params.orgId !== undefined ? params.orgId : await resolveUserPrimaryOrgId(params.userId);
  const provider = params.provider.trim().toLowerCase();
  const model = params.model?.trim().toLowerCase() || null;
  const platformFunded = params.credentialSource === 'managed' || params.credentialSource === 'platform';

  // ── 1. Workspace per-provider governance (all funding sources) ──
  if (orgId) {
    let row: { enabled: boolean; monthlyLimit: number | null } | null = null;
    try {
      row = await db.providerBudgetConfig.findUnique({
        where: { orgId_provider: { orgId, provider } },
        select: { enabled: true, monthlyLimit: true },
      });
    } catch {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.BUDGET_CHECK_FAILED,
        message: `Could not verify the ${provider} budget for this workspace, so the AI call was blocked. Try again or contact your workspace admin.`,
      };
    }
    if (row && !row.enabled) {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.PROVIDER_DISABLED,
        message: `The ${provider} AI provider is disabled for this workspace. A workspace owner/admin can re-enable it in Settings → Provider Budgets.`,
      };
    }
    if (row && row.monthlyLimit != null) {
      const used = await countMonthProviderUsage({ orgId, provider });
      if (used < 0) {
        return {
          allowed: false,
          code: AI_BUDGET_ERROR_CODES.BUDGET_CHECK_FAILED,
          message: `Could not verify this month's ${provider} usage against the workspace limit, so the AI call was blocked. Try again shortly.`,
        };
      }
      if (used >= row.monthlyLimit) {
        return {
          allowed: false,
          code: AI_BUDGET_ERROR_CODES.PROVIDER_BUDGET_EXCEEDED,
          message: `Monthly ${provider} request limit reached for this workspace (${used}/${row.monthlyLimit}). A workspace owner/admin can raise the limit in Settings → Provider Budgets.`,
        };
      }
    }
  }

  // ── 2. Managed-inference budget (platform-funded calls only) ─────
  if (!platformFunded) {
    return { allowed: true, limitBasis: 'unconfigured', remaining: null };
  }

  let monthlyLimit: number | null;
  let limitBasis: ManagedAIBudgetStatus['limitBasis'];
  if (orgId) {
    let row: { enabled: boolean; monthlyLimit: number | null } | null = null;
    try {
      row = await db.providerBudgetConfig.findUnique({
        where: { orgId_provider: { orgId, provider: MANAGED_AI_BUDGET_PROVIDER } },
        select: { enabled: true, monthlyLimit: true },
      });
    } catch {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.BUDGET_CHECK_FAILED,
        message: 'Could not verify the managed AI inference budget for this workspace, so the call was blocked. Try again or contact your workspace admin.',
      };
    }
    if (!row) {
      // DEFAULT OFF: no explicit workspace opt-in → fail closed.
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.MANAGED_NOT_OPTED_IN,
        message:
          'Managed (platform-funded) AI inference is not enabled for this workspace. A workspace owner/admin must enable it with a monthly budget in Settings → Provider Budgets, or connect your own AI provider key (BYOK) in Settings → AI Providers.',
      };
    }
    if (!row.enabled) {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.MANAGED_DISABLED,
        message: 'Managed (platform-funded) AI inference is disabled for this workspace. A workspace owner/admin can re-enable it in Settings → Provider Budgets.',
      };
    }
    monthlyLimit = row.monthlyLimit;
    limitBasis = 'workspace';
  } else {
    const defaults = platformManagedDefaults();
    if (!defaults.enabled) {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.MANAGED_DISABLED,
        message: 'Managed (platform-funded) AI inference is disabled for this platform. Connect your own AI provider key (BYOK) in Settings → AI Providers to keep using AI features.',
      };
    }
    monthlyLimit = defaults.monthlyLimit;
    limitBasis = monthlyLimit != null ? 'platform-env' : 'unconfigured';
  }

  // Approved provider/model selection applies once managed governance
  // is established: always for an opted-in workspace; for personal
  // accounts only when the platform env imposes a managed limit (the
  // unconfigured legacy default keeps the historic provider chain).
  const governanceEstablished = orgId ? true : monthlyLimit != null;
  if (governanceEstablished) {
    const approvedProviders = approvedManagedProviders();
    if (!approvedProviders.includes(provider)) {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.MANAGED_PROVIDER_NOT_APPROVED,
        message: `Provider "${provider}" is not approved for managed (platform-funded) inference. Approved: ${approvedProviders.join(', ')}. Use your own ${provider} key (BYOK) instead.`,
      };
    }
    if (model && !approvedManagedModels().includes(model)) {
      return {
        allowed: false,
        code: AI_BUDGET_ERROR_CODES.MANAGED_MODEL_NOT_APPROVED,
        message: `Model "${params.model}" is not approved for managed (platform-funded) inference on ${provider}.`,
      };
    }
  }

  if (monthlyLimit == null) {
    // Opted in with unlimited ceiling — governance verified, no slot needed.
    return { allowed: true, limitBasis, remaining: null };
  }

  // ── 3. Atomic slot reservation against the hard limit ───────────
  const reservation = await reserveManagedAICallSlot({
    userId: params.userId,
    orgId,
    action: params.action,
    aiProvider: provider,
    model: params.model ?? null,
    attempt: params.attempt,
    monthlyLimit,
  });
  if (reservation.reserved) {
    return { allowed: true, limitBasis, remaining: Math.max(0, monthlyLimit - reservation.slot - 1) };
  }
  if (reservation.reason === 'exhausted') {
    const used = Math.max(0, await countMonthManagedReservations({ orgId, userId: params.userId }));
    return {
      allowed: false,
      code: AI_BUDGET_ERROR_CODES.MANAGED_BUDGET_EXCEEDED,
      message: `Managed AI inference budget exhausted for this ${orgId ? 'workspace' : 'account'} (${used}/${monthlyLimit} calls this month). ${orgId ? 'A workspace owner/admin can raise the budget in Settings → Provider Budgets.' : 'The platform operator can raise MANAGED_AI_MONTHLY_LIMIT.'} You can also connect your own AI provider key (BYOK).`,
    };
  }
  return {
    allowed: false,
    code: AI_BUDGET_ERROR_CODES.BUDGET_CHECK_FAILED,
    message: 'Could not reserve a managed AI inference budget slot, so the call was blocked. Try again shortly.',
  };
}

// ─── User-facing status surface (org provider rows + managed) ─────────

export interface AIBudgetProviderStatus {
  provider: string;
  enabled: boolean;
  monthlyLimit: number | null;
  usageThisMonth: number;
  remaining: number | null;
}

export interface AIBudgetOverview {
  orgId: string | null;
  managed: ManagedAIBudgetStatus;
  providers: AIBudgetProviderStatus[];
}

/** Combined budget status for the authenticated user (status surface). */
export async function getAIBudgetOverview(userId: string): Promise<AIBudgetOverview> {
  const orgId = await resolveUserPrimaryOrgId(userId);
  const managed = await getManagedAIBudgetStatus({ userId, orgId });
  const providers: AIBudgetProviderStatus[] = [];

  if (orgId) {
    let configs: Array<{ provider: string; enabled: boolean; monthlyLimit: number | null }> = [];
    try {
      configs = await db.providerBudgetConfig.findMany({
        where: { orgId, provider: { in: AI_BUDGET_PROVIDERS as unknown as string[] } },
        select: { provider: true, enabled: true, monthlyLimit: true },
      });
    } catch {
      configs = [];
    }
    for (const c of configs) {
      const used = await countMonthProviderUsage({ orgId, provider: c.provider });
      providers.push({
        provider: c.provider,
        enabled: c.enabled,
        monthlyLimit: c.monthlyLimit,
        usageThisMonth: used < 0 ? 0 : used,
        remaining: c.monthlyLimit != null ? Math.max(0, c.monthlyLimit - Math.max(0, used)) : null,
      });
    }
  }

  return { orgId, managed, providers };
}
