// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — User AI Provider Service (Phase 26 v3)
//
// Per-user AI provider credential management + resolution.
//
// Resolution order (per Decision 1):
//   1. UserAIProvider row (encrypted) — user's own key
//   2. process.env (platform-provided key)
//   3. Explicit error (no silent fallback to Z-AI)
//
// All decrypted credentials stay server-side. NEVER returned to browser.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import type { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { recordAuditEvent } from '@/lib/security/audit-chain';
import { appendAuditEventInTx } from '@/lib/security/atomic-audit';
import { sanitizeProviderDiagnostic } from '@/lib/ai/provider-secret-redaction';
import { encryptCredential, decryptCredential, maskCredential, canDecrypt } from '@/lib/crypto/encryption';
import type { ProviderType } from '@/lib/ai/ai-provider';
import { readZaiGatewayConfigStatus } from '@/lib/ai/zai-gateway-config';

export interface UserAIProviderRow {
  id: string;
  userId: string;
  provider: string;
  credentialHint: string;
  modelPreferences: {
    defaultModel?: string;
    allowedModels?: string[];
  };
  status: 'active' | 'inactive' | 'invalid';
  lastValidatedAt: Date | null;
  lastValidationError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// Env var name per provider — matches ai-provider.ts envVar convention.
const PROVIDER_ENV_KEYS: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  local: 'AI_LOCAL_ENDPOINT',
};

/**
 * Connect (or update) a user's AI provider credential.
 * Encrypts the API key with AES-256-GCM, stores only the masked hint
 * in a separate column for UI display.
 */
export async function connectUserAIProvider(params: {
  userId: string;
  provider: string;
  apiKey: string;
  modelPreferences?: { defaultModel?: string; allowedModels?: string[] };
}): Promise<UserAIProviderRow> {
  const { userId, provider, apiKey } = params;
  if (!userId) throw new Error('userId is required');
  if (!provider) throw new Error('provider is required');
  if (provider === 'z-ai') {
    throw new Error('Z-AI is a platform SDK gateway; user-supplied BYOK credentials are not supported.');
  }
  if (!apiKey || apiKey.trim().length < 8) {
    throw new Error('apiKey must be at least 8 characters');
  }
  if (!PROVIDER_ENV_KEYS[provider]) {
    throw new Error(`Unknown provider: ${provider}`);
  }

  const encrypted = encryptCredential(apiKey.trim());
  const hint = maskCredential(apiKey.trim());
  const preferences = params.modelPreferences || {};
  const defaultModel = preferences.defaultModel?.trim();
  if (preferences.defaultModel !== undefined && (!defaultModel || defaultModel.length > 160)) {
    throw new Error('defaultModel must be between 1 and 160 characters');
  }
  const allowedModels = preferences.allowedModels;
  if (allowedModels && (
    !Array.isArray(allowedModels) ||
    allowedModels.length > 100 ||
    allowedModels.some((model) => typeof model !== 'string' || model.length === 0 || model.length > 160)
  )) {
    throw new Error('allowedModels must contain at most 100 model IDs of 1–160 characters');
  }
  const modelPrefs = JSON.stringify({
    ...(defaultModel ? { defaultModel } : {}),
    ...(allowedModels ? { allowedModels: Array.from(new Set(allowedModels)) } : {}),
  });

  const row = await db.$transaction(async (tx) => {
    const saved = await tx.userAIProvider.upsert({
      where: { userId_provider: { userId, provider } },
      create: {
        userId, provider,
        encryptedCredential: encrypted,
        credentialHint: hint,
        modelPreferences: modelPrefs,
        // Stored credentials are not trusted for inference until an
        // explicit provider validation succeeds.
        status: 'inactive',
        lastValidatedAt: null,
      },
      update: {
        encryptedCredential: encrypted,
        credentialHint: hint,
        modelPreferences: modelPrefs,
        status: 'inactive',
        lastValidatedAt: null,
        lastValidationError: null,
      },
    });

    await recordCredentialAudit(tx, {
      actorId: userId,
      action: 'ai_provider_credential_connected',
      resourceId: saved.id,
      details: { provider, credentialHint: hint, validationStatus: 'inactive' },
      severity: 'HIGH',
      securityEventType: 'ai_provider_credential_connected',
    });
    return saved;
  });

  return toApiShape(row);
}

/**
 * Update non-secret model preferences without requiring the user to resubmit
 * or expose their encrypted provider credential.
 */
export async function updateUserAIProviderModelPreferences(params: {
  userId: string;
  provider: string;
  modelPreferences: { defaultModel?: string; allowedModels?: string[] };
}): Promise<UserAIProviderRow> {
  const { userId, provider, modelPreferences } = params;
  if (provider === 'z-ai') {
    throw new Error('Z-AI is a platform SDK gateway; per-user provider preferences are not supported.');
  }
  if (!userId || !PROVIDER_ENV_KEYS[provider]) throw new Error('Unknown provider or missing userId');

  const defaultModel = modelPreferences.defaultModel?.trim();
  if (modelPreferences.defaultModel !== undefined && (!defaultModel || defaultModel.length > 160)) {
    throw new Error('defaultModel must be between 1 and 160 characters');
  }
  const allowedModels = modelPreferences.allowedModels;
  if (allowedModels && (
    !Array.isArray(allowedModels) ||
    allowedModels.length > 100 ||
    allowedModels.some((model) => typeof model !== 'string' || model.length === 0 || model.length > 160)
  )) {
    throw new Error('allowedModels must contain at most 100 model IDs of 1–160 characters');
  }

  const updated = await db.$transaction(async (tx) => {
    const existing = await tx.userAIProvider.findUnique({
      where: { userId_provider: { userId, provider } },
    });
    if (!existing) throw new Error('Connect this provider before updating its model preferences');

    const saved = await tx.userAIProvider.update({
      where: { userId_provider: { userId, provider } },
      data: {
        modelPreferences: JSON.stringify({
          ...(defaultModel ? { defaultModel } : {}),
          ...(allowedModels ? { allowedModels: Array.from(new Set(allowedModels)) } : {}),
        }),
      },
    });
    await recordCredentialAudit(tx, {
      actorId: userId,
      action: 'ai_provider_preferences_updated',
      resourceId: saved.id,
      details: { provider },
      severity: 'LOW',
      securityEventType: 'ai_provider_preferences_updated',
    });
    return saved;
  });
  return toApiShape(updated);
}

/**
 * Disconnect (delete) a user's AI provider credential.
 * Removes the encrypted credential entirely.
 */
export async function disconnectUserAIProvider(params: {
  userId: string;
  provider: string;
}): Promise<{ disconnected: boolean }> {
  const { userId, provider } = params;
  // W1-C (Mandate 4.3): the credential deletion and its MANDATORY audit
  // event commit atomically in ONE transaction (audit failure rolls the
  // deletion back). The audit never records key material — only the
  // provider name and the masked hint. Disconnect is idempotent: a
  // missing row still runs the (no-op) deleteMany.
  const result = await db.$transaction(async (tx) => {
    const existing = await tx.userAIProvider.findUnique({
      where: { userId_provider: { userId, provider } },
      select: { id: true, credentialHint: true },
    });

    const deleted = await tx.userAIProvider.deleteMany({ where: { userId, provider } });
    if (deleted.count > 0) {
      await recordCredentialAudit(tx, {
        actorId: userId,
        action: 'ai_provider_credential_disconnected',
        resourceId: existing?.id ?? `${userId}:${provider}`,
        details: {
          provider,
          ...(existing?.credentialHint ? { credentialHint: existing.credentialHint } : {}),
        },
        severity: 'HIGH',
        securityEventType: 'ai_provider_credential_disconnected',
      });
    }
    return deleted;
  });
  return { disconnected: result.count > 0 };
}

/**
 * List all connected AI providers for a user.
 * Returns masked hints only — NEVER the decrypted key.
 */
export async function listUserAIProviders(userId: string): Promise<UserAIProviderRow[]> {
  const rows = await db.userAIProvider.findMany({
    where: { userId },
    orderBy: { provider: 'asc' },
  });
  return rows.map(toApiShape);
}

/**
 * Resolve a credential for an explicit validation request.
 *
 * Unlike the inference resolver, this may decrypt a saved inactive/invalid
 * BYOK row so the user can deliberately re-validate it. It never falls back
 * to a platform credential when a BYOK row exists.
 */
export async function resolveProviderApiKeyForValidation(userId: string, provider: string): Promise<{
  apiKey: string;
  source: 'user' | 'platform';
  /** Non-secret fingerprint used to prevent activating a key rotated during validation. */
  credentialVersion?: string;
}> {
  const userRow = await db.userAIProvider.findUnique({
    where: { userId_provider: { userId, provider } },
  });

  if (userRow) {
    if (!canDecrypt(userRow.encryptedCredential)) {
      throw new Error(`Stored ${provider} credential cannot be decrypted. Reconnect this provider.`);
    }
    try {
      const decrypted = decryptCredential(userRow.encryptedCredential);
      if (!decrypted) throw new Error('Decryption returned an empty credential');
      return {
        apiKey: decrypted,
        source: 'user',
        credentialVersion: createHash('sha256').update(userRow.encryptedCredential).digest('hex'),
      };
    } catch {
      throw new Error(`Stored ${provider} credential cannot be decrypted. Reconnect this provider.`);
    }
  }

  const resolved = await resolveProviderApiKey(userId, provider);
  return { ...resolved };
}

/**
 * Resolve the API key for a (userId, provider) pair.
 *
 * Resolution order (per Decision 1):
 *   1. UserAIProvider row (encrypted) — user's own key
 *   2. process.env (platform-provided key)
 *   3. throw ExplicitProviderUnavailableError
 *
 * The decrypted value is returned ONLY to the server-side caller
 * (executeAICompletion). NEVER returned to the browser.
 */
export async function resolveProviderApiKey(userId: string, provider: string): Promise<{
  apiKey: string;
  source: 'user' | 'platform';
  /** Non-secret fingerprint used to prevent stale validation failures invalidating rotated keys. */
  credentialVersion?: string;
}> {
  // 1. User-connected credential
  const userRow = await db.userAIProvider.findUnique({
    where: { userId_provider: { userId, provider } },
  });
  if (userRow) {
    // A saved BYOK choice is authoritative regardless of its current health.
    // Never switch to a platform-paid credential after the user's own key has
    // been rejected, disabled, or otherwise marked unavailable.
    if (userRow.status !== 'active') {
      throw new ExplicitProviderUnavailableError(
        provider,
        `Stored ${provider} credential is ${userRow.status}. Reconnect or re-enable it before retrying.`,
      );
    }
    if (!canDecrypt(userRow.encryptedCredential)) {
      throw new Error(`Stored ${provider} credential cannot be decrypted. Reconnect this provider.`);
    }
    try {
      const decrypted = decryptCredential(userRow.encryptedCredential);
      if (!decrypted) throw new Error('Decryption returned an empty credential');
      return {
        apiKey: decrypted,
        source: 'user',
        credentialVersion: createHash('sha256').update(userRow.encryptedCredential).digest('hex'),
      };
    } catch {
      throw new Error(`Stored ${provider} credential cannot be decrypted. Reconnect this provider.`);
    }
  }

  // 2. Personal-key mode never silently pays with a platform environment
  // credential for an explicitly selected slot.
  const routingPreferences = await getUserAIRoutingPreferences(userId);
  const envKey = PROVIDER_ENV_KEYS[provider];
  if (routingPreferences.mode === 'byok') {
    throw new ExplicitProviderUnavailableError(
      provider,
      'BYOK mode is active, but no active personal ' + provider +
        ' key is connected. Connect and validate your key in Account Settings, or deliberately switch back to AcquisitionOS-managed AI.',
    );
  }

  // 3. Platform-managed credential is permitted only in managed mode.

  if (envKey) {
    const envValue = process.env[envKey];
    if (envValue && envValue.trim().length > 0) {
      return { apiKey: envValue.trim(), source: 'platform' };
    }
  }

  // 3. Explicit error
  throw new ExplicitProviderUnavailableError(
    provider,
    `Provider "${provider}" is not configured. Connect it in Settings → Integrations → AI Providers, or ask the platform operator to set ${envKey || 'the env var'}.`,
  );
}

/**
 * Check whether a (userId, provider) pair has ANY usable credential.
 * Returns true if either user-connected or platform-provided key exists.
 */
export async function isProviderAvailable(userId: string, provider: string): Promise<{
  available: boolean;
  source: 'user' | 'platform' | 'none';
}> {
  if (provider === 'z-ai') {
    const gateway = readZaiGatewayConfigStatus();
    return gateway.resolved && gateway.hasToken
      ? { available: true, source: 'platform' }
      : { available: false, source: 'none' };
  }

  const userRow = await db.userAIProvider.findUnique({
    where: { userId_provider: { userId, provider } },
  });
  if (userRow) {
    // A saved but inactive/invalid/corrupt BYOK row blocks managed fallback.
    return userRow.status === 'active' && canDecrypt(userRow.encryptedCredential)
      ? { available: true, source: 'user' }
      : { available: false, source: 'none' };
  }
  const routingPreferences = await getUserAIRoutingPreferences(userId);
  if (routingPreferences.mode === 'byok') {
    return { available: false, source: 'none' };
  }
  const envKey = PROVIDER_ENV_KEYS[provider];
  if (envKey && process.env[envKey] && process.env[envKey]!.trim().length > 0) {
    return { available: true, source: 'platform' };
  }
  return { available: false, source: 'none' };
}

/**
 * Promote a BYOK credential to active only after an explicit successful
 * validation request. The state change and audit event commit together.
 */
export async function markProviderValidated(params: {
  userId: string;
  provider: string;
  credentialVersion?: string;
}): Promise<void> {
  await db.$transaction(async (tx) => {
    const existing = await tx.userAIProvider.findUnique({
      where: { userId_provider: { userId: params.userId, provider: params.provider } },
      select: { id: true, status: true, encryptedCredential: true },
    });
    if (!existing || !params.credentialVersion) return;

    // A newer connect/update may have replaced the credential while the
    // provider validation request was in flight. Do not activate a key that
    // was not the exact ciphertext version that passed validation.
    const currentVersion = createHash('sha256').update(existing.encryptedCredential).digest('hex');
    if (currentVersion !== params.credentialVersion) return;

    const validatedAt = new Date();
    const changed = await tx.userAIProvider.updateMany({
      where: {
        userId: params.userId,
        provider: params.provider,
        encryptedCredential: existing.encryptedCredential,
      },
      data: {
        status: 'active',
        lastValidatedAt: validatedAt,
        lastValidationError: null,
      },
    });
    if (changed.count > 0) {
      await recordCredentialAudit(tx, {
        actorId: params.userId,
        action: 'ai_provider_credential_validated',
        resourceId: existing.id,
        details: {
          provider: params.provider,
          previousStatus: existing.status,
          status: 'active',
        },
        severity: 'HIGH',
        securityEventType: 'ai_provider_credential_validated',
      });
    }
  });
}

/**
 * Mark a provider's credential as invalid (e.g., after a 401 from the provider).
 */
export async function markProviderInvalid(params: {
  userId: string;
  provider: string;
  error: string;
  credentialVersion?: string;
}): Promise<void> {
  await db.$transaction(async (tx) => {
    const existing = await tx.userAIProvider.findUnique({
      where: { userId_provider: { userId: params.userId, provider: params.provider } },
      select: { id: true, status: true, encryptedCredential: true },
    });
    if (!existing) return;

    // An older provider call must not invalidate a credential that was
    // replaced while that call was in flight.
    if (params.credentialVersion) {
      const currentVersion = createHash('sha256').update(existing.encryptedCredential).digest('hex');
      if (currentVersion !== params.credentialVersion) return;
    }

    const changed = await tx.userAIProvider.updateMany({
      where: {
        userId: params.userId,
        provider: params.provider,
        ...(params.credentialVersion ? { encryptedCredential: existing.encryptedCredential } : {}),
      },
      data: {
        status: 'invalid',
        lastValidationError: sanitizeProviderDiagnostic(params.error),
      },
    });
    if (changed.count > 0) {
      await recordCredentialAudit(tx, {
        actorId: params.userId,
        action: 'ai_provider_credential_invalidated',
        resourceId: existing.id,
        details: { provider: params.provider, previousStatus: existing.status, status: 'invalid' },
        severity: 'HIGH',
        outcome: 'failed',
        securityEventType: 'ai_provider_credential_invalidated',
      });
    }
  });
}

export type AIExecutionMode = 'managed' | 'byok';

export interface AIRoutingPreferences {
  mode: AIExecutionMode;
  defaultProvider: string | null;
  defaultModel: string | null;
}

export interface ResolvedDefaultAIProvider {
  provider: ProviderType;
  model?: string;
  credential?: string;
  credentialVersion?: string;
  source: 'managed' | 'user';
}

/**
 * Read personal AI routing preferences. Missing settings preserve the
 * AcquisitionOS-managed default for every existing account.
 */
export async function getUserAIRoutingPreferences(userId: string): Promise<AIRoutingPreferences> {
  const row = await db.userSettings.findUnique({
    where: { userId },
    select: {
      aiExecutionMode: true,
      aiByokDefaultProvider: true,
      aiByokDefaultModel: true,
    },
  });

  return {
    mode: row?.aiExecutionMode === 'byok' ? 'byok' : 'managed',
    defaultProvider: row?.aiByokDefaultProvider || null,
    defaultModel: row?.aiByokDefaultModel || null,
  };
}

/**
 * Update personal AI routing preferences. BYOK mode can only be enabled
 * against a currently active, decryptable, user-owned credential. The
 * preference write and actor-attributed audit event commit atomically.
 */
export async function updateUserAIRoutingPreferences(params: {
  userId: string;
  mode: AIExecutionMode;
  defaultProvider?: string | null;
  defaultModel?: string | null;
}): Promise<AIRoutingPreferences> {
  if (!params.userId) throw new Error('userId is required');
  if (params.mode !== 'managed' && params.mode !== 'byok') {
    throw new Error('AI execution mode must be managed or byok');
  }

  const provider = params.defaultProvider?.trim() || null;
  const model = params.defaultModel?.trim() || null;

  if (provider && (!PROVIDER_ENV_KEYS[provider] || provider === 'z-ai')) {
    throw new Error('Choose a supported personal API-key provider. Z-AI is managed by AcquisitionOS.');
  }
  if (model && model.length > 160) {
    throw new Error('Default model must be 160 characters or fewer');
  }
  if (params.mode === 'byok' && !provider) {
    throw new Error('Connect and validate a personal provider key before selecting BYOK mode.');
  }

  return db.$transaction(async (tx) => {
    if (params.mode === 'byok' && provider) {
      const credential = await tx.userAIProvider.findUnique({
        where: { userId_provider: { userId: params.userId, provider } },
        select: { id: true, status: true, encryptedCredential: true },
      });
      if (!credential || credential.status !== 'active' || !canDecrypt(credential.encryptedCredential)) {
        throw new Error('The selected personal provider key is not active and validated. Validate it before selecting BYOK mode.');
      }
    }

    const saved = await tx.userSettings.upsert({
      where: { userId: params.userId },
      create: {
        userId: params.userId,
        aiExecutionMode: params.mode,
        aiByokDefaultProvider: provider,
        aiByokDefaultModel: model,
      },
      update: {
        aiExecutionMode: params.mode,
        aiByokDefaultProvider: provider,
        aiByokDefaultModel: model,
      },
      select: {
        aiExecutionMode: true,
        aiByokDefaultProvider: true,
        aiByokDefaultModel: true,
      },
    });

    const event = await recordAuditEvent({
      actorId: params.userId,
      action: 'ai_provider_routing_preferences_updated',
      resource: 'ai_provider_routing_preferences',
      details: {
        mode: params.mode,
        defaultProvider: provider,
        defaultModel: model,
      },
      severity: 'MEDIUM',
      outcome: 'success',
      securityEventType: 'ai_provider_routing_preferences_updated',
    }, tx);
    if (!event) {
      throw new Error('Required AI routing preference audit event was not persisted');
    }

    return {
      mode: saved.aiExecutionMode === 'byok' ? 'byok' : 'managed',
      defaultProvider: saved.aiByokDefaultProvider || null,
      defaultModel: saved.aiByokDefaultModel || null,
    };
  });
}

/**
 * Resolve the default for calls that do not explicitly name a provider.
 * Managed remains the default. BYOK mode requires the selected user's own
 * active key; this helper deliberately does not fall back to process.env.
 */
export async function resolveDefaultAIProvider(userId: string): Promise<ResolvedDefaultAIProvider> {
  const preferences = await getUserAIRoutingPreferences(userId);

  if (preferences.mode === 'managed') {
    return {
      provider: 'z-ai',
      model: process.env.ZAI_MODEL?.trim() || 'glm-4.6',
      source: 'managed',
    };
  }

  const provider = preferences.defaultProvider;
  if (!provider || !PROVIDER_ENV_KEYS[provider] || provider === 'z-ai') {
    throw new Error('BYOK mode is selected but no personal default provider is configured. Choose a validated key in Account Settings → Integrations → AI Providers.');
  }

  const row = await db.userAIProvider.findUnique({
    where: { userId_provider: { userId, provider } },
    select: { status: true, encryptedCredential: true, modelPreferences: true },
  });
  if (!row || row.status !== 'active') {
    throw new Error('Your selected provider key is not active. Reconnect and validate it in Account Settings.');
  }
  if (!canDecrypt(row.encryptedCredential)) {
    throw new Error('Your selected provider key cannot be decrypted. Reconnect it before using BYOK.');
  }

  let savedModel: string | undefined;
  try {
    const parsed = JSON.parse(row.modelPreferences || '{}') as { defaultModel?: string };
    savedModel = parsed.defaultModel?.trim() || undefined;
  } catch {
    savedModel = undefined;
  }

  return {
    provider: provider as ProviderType,
    model: preferences.defaultModel || savedModel,
    credential: decryptCredential(row.encryptedCredential),
    credentialVersion: createHash('sha256').update(row.encryptedCredential).digest('hex'),
    source: 'user',
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────

async function recordCredentialAudit(
  tx: Prisma.TransactionClient,
  params: {
    actorId: string;
    action: string;
    resourceId?: string;
    details: Record<string, unknown>;
    severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    outcome?: 'success' | 'denied' | 'failed' | 'confirmed';
    securityEventType: string;
  },
): Promise<void> {
  const event = await recordAuditEvent({
    actorId: params.actorId,
    action: params.action,
    resource: 'ai_provider_credential',
    resourceId: params.resourceId,
    details: params.details,
    severity: params.severity,
    outcome: params.outcome || 'success',
    securityEventType: params.securityEventType,
  }, tx);
  if (!event) {
    // The chain writer only swallows failures when it was handed the
    // default db client (a real transaction client rethrows). The audit
    // event is MANDATORY (Mandate 4.3): fall back to a direct append on
    // the same transaction client so a failed audit write still fails —
    // and rolls back — the credential mutation.
    await appendAuditEventInTx(tx, {
      actorId: params.actorId,
      action: params.action,
      resource: 'ai_provider_credential',
      resourceId: params.resourceId,
      details: params.details,
      severity: params.severity,
      outcome: params.outcome || 'success',
    });
  }
}

function toApiShape(row: {
  id: string; userId: string; provider: string;
  credentialHint: string; modelPreferences: string;
  status: string; lastValidatedAt: Date | null; lastValidationError: string | null;
  createdAt: Date; updatedAt: Date;
}): UserAIProviderRow {
  let modelPrefs: UserAIProviderRow['modelPreferences'] = {};
  try { modelPrefs = JSON.parse(row.modelPreferences || '{}'); } catch { /* keep default */ }
  return {
    id: row.id, userId: row.userId, provider: row.provider,
    credentialHint: row.credentialHint,
    modelPreferences: modelPrefs,
    status: row.status as UserAIProviderRow['status'],
    lastValidatedAt: row.lastValidatedAt,
    lastValidationError: row.lastValidationError,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

export class ExplicitProviderUnavailableError extends Error {
  public readonly provider: string;
  constructor(provider: string, message: string) {
    super(message);
    this.name = 'ExplicitProviderUnavailableError';
    this.provider = provider;
  }
}
