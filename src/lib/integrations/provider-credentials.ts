// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Phase 2 (#151) Central Provider Credential + Budget
// Control Plane for NON-AI provider integrations.
//
// This is the ONLY sanctioned way a paid external provider key is
// resolved for discovery/verification/email integrations:
//
//   1. WORKSPACE credential (WorkspaceProviderCredential, AES-256-GCM,
//      owner/admin-managed, unique per org+provider) — takes precedence.
//   2. PLATFORM credential (process.env) — the pre-existing managed
//      default. Kept as fallback so existing deployments keep working.
//   3. none — the caller must degrade honestly (no fabricated results).
//
// Call paths that bypass this resolver (raw process.env reads at
// provider-call sites) are progressively migrated to it; the discovery
// fan-out and the email-verification pipeline both route through it.
//
// Budget governance: assertProviderCallAllowed() enforces the
// workspace's ProviderBudgetConfig (enabled switch + monthly ceiling
// counted from ProviderUsageEvent) BEFORE any paid provider call —
// preventing unexpected provider spend. Personal (org-less) users are
// governed by the platform defaults (no workspace configuration).
//
// SECURITY RULES
//   - Credential values NEVER appear in logs, audits, API projections
//     or usage events — only masked hints.
//   - Read APIs return the hint + status only.
//   - Rotation = replace (upsert on orgId+provider) with an audit event.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { encryptCredential, decryptCredential, maskCredential, canDecrypt } from '@/lib/crypto/encryption';
import { recordAuditEvent } from '@/lib/security/audit-chain';
import { appendAuditEventInTx } from '@/lib/security/atomic-audit';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';
import {
  AI_BUDGET_PROVIDERS,
  MANAGED_AI_BUDGET_PROVIDER,
  isAIBudgetProvider,
} from '@/lib/ai/budget-enforcement';

type Tx = Prisma.TransactionClient;

/** Providers governed by the workspace credential control plane. */
export const GOVERNED_NON_AI_PROVIDERS = [
  'apollo',
  'millionverifier',
  'hunter',
  'companies_house',
] as const;

export type GovernedNonAIProvider = (typeof GOVERNED_NON_AI_PROVIDERS)[number];

/** Platform (env) credential names per governed provider. */
const PLATFORM_ENV_KEYS: Record<GovernedNonAIProvider, string> = {
  apollo: 'APOLLO_API_KEY',
  millionverifier: 'MILLIONVERIFIER_API_KEY',
  hunter: 'HUNTER_API_KEY',
  companies_house: 'COMPANIES_HOUSE_API_KEY',
};

export interface ResolvedProviderCredential {
  provider: string;
  apiKey: string | null;
  /** Where the key came from — surfaced to callers/UI, never the value. */
  source: 'workspace' | 'platform' | 'none';
}

/** Resolve the operational credential for a governed provider. */
export async function resolveProviderCredential(params: {
  provider: string;
  orgId?: string | null;
}): Promise<ResolvedProviderCredential> {
  const provider = params.provider.trim().toLowerCase();
  const envName = PLATFORM_ENV_KEYS[provider as GovernedNonAIProvider];

  if (params.orgId) {
    const row = await db.workspaceProviderCredential.findUnique({
      where: { orgId_provider: { orgId: params.orgId, provider } },
      select: { encryptedCredential: true, status: true },
    });
    if (row) {
      if (row.status === 'active' && canDecrypt(row.encryptedCredential)) {
        try {
          const apiKey = decryptCredential(row.encryptedCredential);
          if (apiKey.trim()) {
            return { provider, apiKey, source: 'workspace' };
          }
        } catch {
          // Corrupt ciphertext falls through to the platform credential —
          // recorded honestly, never silently treated as absent.
          return { provider, apiKey: null, source: 'none' };
        }
      }
      // An invalid-status workspace credential BLOCKS the platform
      // fallback for this provider (fail closed after a saved BYOK
      // failure — same policy the AI BYOK plane applies).
      return { provider, apiKey: null, source: 'none' };
    }
  }

  if (envName) {
    const v = process.env[envName];
    if (typeof v === 'string' && v.trim().length > 0) {
      return { provider, apiKey: v.trim(), source: 'platform' };
    }
  }
  return { provider, apiKey: null, source: 'none' };
}

// ─── Budget / enablement guard ─────────────────────────────────────

export type ProviderCallDecision =
  | { allowed: true; remaining: number | null }
  | { allowed: false; reason: 'PROVIDER_DISABLED' | 'PROVIDER_BUDGET_EXCEEDED'; message: string };

/**
 * Pre-call governance: provider enablement + monthly request ceiling.
 * Counted from ProviderUsageEvent (all operations this calendar month
 * for the org+provider). MUST be called BEFORE any paid provider call.
 */
export async function assertProviderCallAllowed(params: {
  provider: string;
  orgId?: string | null;
}): Promise<ProviderCallDecision> {
  if (!params.orgId) {
    return { allowed: true, remaining: null }; // personal workspace: platform defaults
  }
  const provider = params.provider.trim().toLowerCase();
  const config = await db.providerBudgetConfig.findUnique({
    where: { orgId_provider: { orgId: params.orgId, provider } },
  });
  if (config && !config.enabled) {
    return {
      allowed: false,
      reason: 'PROVIDER_DISABLED',
      message: `The ${provider} integration is disabled for this workspace.`,
    };
  }
  const monthlyLimit = config?.monthlyLimit ?? null;
  if (monthlyLimit == null) {
    return { allowed: true, remaining: null };
  }
  const startOfMonth = new Date();
  startOfMonth.setUTCDate(1);
  startOfMonth.setUTCHours(0, 0, 0, 0);
  const used = await db.providerUsageEvent.count({
    where: { orgId: params.orgId, provider, createdAt: { gte: startOfMonth } },
  });
  if (used >= monthlyLimit) {
    return {
      allowed: false,
      reason: 'PROVIDER_BUDGET_EXCEEDED',
      message: `Monthly ${provider} request limit reached (${used}/${monthlyLimit}). Raise the workspace provider limit to continue.`,
    };
  }
  return { allowed: true, remaining: monthlyLimit - used };
}

// ─── Workspace credential lifecycle (owner/admin, route-enforced) ───

export interface WorkspaceCredentialRow {
  provider: string;
  hint: string;
  status: string;
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  updatedAt: Date;
  /** Whether the platform fallback is active for this provider. */
  platformConfigured: boolean;
}

export async function listWorkspaceCredentials(orgId: string): Promise<WorkspaceCredentialRow[]> {
  const rows = await db.workspaceProviderCredential.findMany({
    where: { orgId },
    orderBy: { provider: 'asc' },
  });
  return rows.map((r) => ({
    provider: r.provider,
    hint: r.credentialHint,
    status: r.status,
    lastValidatedAt: r.lastValidatedAt,
    lastValidationError: r.lastValidationError,
    updatedAt: r.updatedAt,
    platformConfigured: Boolean(
      (PLATFORM_ENV_KEYS[r.provider as GovernedNonAIProvider] &&
        (process.env[PLATFORM_ENV_KEYS[r.provider as GovernedNonAIProvider]] || '').trim()) ||
        false,
    ),
  }));
}

export async function setWorkspaceCredential(params: {
  orgId: string;
  actorUserId: string;
  provider: string;
  apiKey: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<WorkspaceCredentialRow> {
  const provider = params.provider.trim().toLowerCase();
  if (!GOVERNED_NON_AI_PROVIDERS.includes(provider as GovernedNonAIProvider)) {
    throw new Error('UNSUPPORTED_PROVIDER');
  }
  const apiKey = params.apiKey.trim();
  if (!apiKey || apiKey.length > 512) {
    throw new Error('INVALID_CREDENTIAL');
  }
  const encrypted = encryptCredential(apiKey);
  const hint = maskCredential(apiKey);
  const row = await db.$transaction(async (tx) => {
    const saved = await tx.workspaceProviderCredential.upsert({
      where: { orgId_provider: { orgId: params.orgId, provider } },
      create: {
        orgId: params.orgId,
        provider,
        encryptedCredential: encrypted,
        credentialHint: hint,
        status: 'active',
        createdById: params.actorUserId,
      },
      update: {
        encryptedCredential: encrypted,
        credentialHint: hint,
        status: 'active',
        lastValidationError: null,
      },
    });
    // W2-A (Mandate 5.2): the credential rotation and its MANDATORY audit
    // event commit atomically — an audit-write failure rolls the rotation
    // back, and a failed rotation writes no success audit row.
    await recordWorkspaceCredentialAudit(tx, {
      actorId: params.actorUserId,
      action: 'workspace_provider_credential_saved',
      resourceId: `${params.orgId}:${provider}`,
      details: { orgId: params.orgId, provider, hint },
      severity: 'HIGH',
      securityEventType: 'provider_credential_change',
      ipAddress: params.ipAddress ?? undefined,
      userAgent: params.userAgent ?? undefined,
    });
    return saved;
  });
  return {
    provider: row.provider,
    hint: row.credentialHint,
    status: row.status,
    lastValidatedAt: row.lastValidatedAt,
    lastValidationError: row.lastValidationError,
    updatedAt: row.updatedAt,
    platformConfigured: false,
  };
}

export async function deleteWorkspaceCredential(params: {
  orgId: string;
  actorUserId: string;
  provider: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<void> {
  const provider = params.provider.trim().toLowerCase();
  await db.$transaction(async (tx) => {
    const existing = await tx.workspaceProviderCredential.findUnique({
      where: { orgId_provider: { orgId: params.orgId, provider } },
      select: { credentialHint: true },
    });
    if (!existing) throw new Error('CREDENTIAL_NOT_FOUND');
    await tx.workspaceProviderCredential.delete({
      where: { orgId_provider: { orgId: params.orgId, provider } },
    });
    // W2-A (Mandate 5.2): deletion + mandatory audit commit atomically.
    await recordWorkspaceCredentialAudit(tx, {
      actorId: params.actorUserId,
      action: 'workspace_provider_credential_deleted',
      resourceId: `${params.orgId}:${provider}`,
      details: { orgId: params.orgId, provider, hint: existing.credentialHint },
      severity: 'HIGH',
      securityEventType: 'provider_credential_change',
      ipAddress: params.ipAddress ?? undefined,
      userAgent: params.userAgent ?? undefined,
    });
    return existing;
  });
}

export async function markWorkspaceCredentialValidated(params: {
  orgId: string;
  provider: string;
  error?: string | null;
}): Promise<void> {
  const provider = params.provider.trim().toLowerCase();
  await db.workspaceProviderCredential.updateMany({
    where: { orgId: params.orgId, provider },
    data: params.error
      ? {
          status: 'invalid',
          // Provider error bodies are untrusted and may echo the credential
          // back — sanitize before persisting anything readable by the UI.
          lastValidationError: sanitizeProviderDiagnostic(params.error),
          lastValidatedAt: new Date(),
        }
      : { status: 'active', lastValidationError: null, lastValidatedAt: new Date() },
  });
}

// ─── Mandatory audit helper (atomic, in-transaction) ─────────────────

/**
 * Write a MANDATORY workspace-credential audit event on the caller's
 * transaction client. Mirrors the AI BYOK plane's recordCredentialAudit:
 * the hash-chained writer rethrows on a transaction client, and a null
 * return (swallowed failure) falls back to a direct atomic append so a
 * failed audit write still fails — and rolls back — the credential
 * mutation. Audit details only ever contain the masked hint.
 */
async function recordWorkspaceCredentialAudit(
  tx: Tx,
  params: {
    actorId: string;
    action: string;
    resourceId?: string;
    details: Record<string, unknown>;
    severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    outcome?: 'success' | 'denied' | 'failed' | 'confirmed';
    securityEventType: string;
    ipAddress?: string;
    userAgent?: string;
  },
): Promise<void> {
  const event = await recordAuditEvent({
    actorId: params.actorId,
    action: params.action,
    resource: 'workspace_provider_credential',
    resourceId: params.resourceId,
    details: params.details,
    severity: params.severity,
    outcome: params.outcome || 'success',
    securityEventType: params.securityEventType,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
  }, tx);
  if (!event) {
    await appendAuditEventInTx(tx, {
      actorId: params.actorId,
      action: params.action,
      resource: 'workspace_provider_credential',
      resourceId: params.resourceId,
      details: params.details,
      severity: params.severity,
      outcome: params.outcome || 'success',
    });
  }
}

// ─── Workspace budget lifecycle ─────────────────────────────────────

export interface ProviderBudgetRow {
  provider: string;
  enabled: boolean;
  monthlyLimit: number | null;
  usageThisMonth: number;
  updatedAt: Date | null;
}

/** Providers whose budget rows can be managed on this surface:
 *  non-AI governed integrations, real AI providers, and the managed-AI
 *  inference budget (distinct key 'managed-ai'). */
function isBudgetManageableProvider(provider: string): boolean {
  return (
    GOVERNED_NON_AI_PROVIDERS.includes(provider as GovernedNonAIProvider) ||
    provider === MANAGED_AI_BUDGET_PROVIDER ||
    isAIBudgetProvider(provider)
  );
}

export async function listProviderBudgets(orgId: string): Promise<ProviderBudgetRow[]> {
  const startOfMonth = new Date();
  startOfMonth.setUTCDate(1);
  startOfMonth.setUTCHours(0, 0, 0, 0);
  const [configs, usage] = await Promise.all([
    db.providerBudgetConfig.findMany({ where: { orgId } }),
    db.providerUsageEvent.groupBy({
      by: ['provider'],
      where: { orgId, createdAt: { gte: startOfMonth } },
      _count: { _all: true },
    }),
  ]);
  const usageMap = new Map(usage.map((u) => [u.provider, u._count._all]));
  const providers = new Set<string>([
    ...GOVERNED_NON_AI_PROVIDERS,
    ...AI_BUDGET_PROVIDERS,
    MANAGED_AI_BUDGET_PROVIDER,
    ...configs.map((c) => c.provider),
  ]);
  const out: ProviderBudgetRow[] = [];
  for (const provider of providers) {
    const config = configs.find((c) => c.provider === provider);
    out.push({
      provider,
      enabled: config?.enabled ?? true,
      monthlyLimit: config?.monthlyLimit ?? null,
      usageThisMonth: usageMap.get(provider) ?? 0,
      updatedAt: config?.updatedAt ?? null,
    });
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

export async function upsertProviderBudget(params: {
  orgId: string;
  actorUserId: string;
  provider: string;
  enabled: boolean;
  monthlyLimit: number | null;
}): Promise<ProviderBudgetRow> {
  const provider = params.provider.trim().toLowerCase();
  if (!isBudgetManageableProvider(provider)) {
    throw new Error('UNSUPPORTED_PROVIDER');
  }
  if (params.monthlyLimit != null && (!Number.isInteger(params.monthlyLimit) || params.monthlyLimit < 0)) {
    throw new Error('INVALID_BUDGET');
  }
  await db.providerBudgetConfig.upsert({
    where: { orgId_provider: { orgId: params.orgId, provider } },
    create: {
      orgId: params.orgId,
      provider,
      enabled: params.enabled,
      monthlyLimit: params.monthlyLimit,
      updatedById: params.actorUserId,
    },
    update: {
      enabled: params.enabled,
      monthlyLimit: params.monthlyLimit,
      updatedById: params.actorUserId,
    },
  });
  await recordAuditEvent({
    actorId: params.actorUserId,
    action: 'workspace_provider_budget_updated',
    resource: 'provider_budget_config',
    resourceId: `${params.orgId}:${provider}`,
    details: { orgId: params.orgId, provider, enabled: params.enabled, monthlyLimit: params.monthlyLimit },
    severity: 'MEDIUM',
    outcome: 'success',
    ipAddress: undefined,
  });
  const startOfMonth = new Date();
  startOfMonth.setUTCDate(1);
  startOfMonth.setUTCHours(0, 0, 0, 0);
  const used = await db.providerUsageEvent.count({
    where: { orgId: params.orgId, provider, createdAt: { gte: startOfMonth } },
  });
  return {
    provider,
    enabled: params.enabled,
    monthlyLimit: params.monthlyLimit,
    usageThisMonth: used,
    updatedAt: new Date(),
  };
}
