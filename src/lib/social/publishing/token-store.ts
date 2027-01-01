// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Publishing Token Store (W4-A)
//
// Encrypted-at-rest storage for LinkedIn/Instagram OAuth token
// bundles (AES-256-GCM, same key convention as the telegram/whatsapp
// services). Tokens are NEVER returned in plaintext by any read API
// — `maskTokenForDisplay` is the only display form.
//
// Schema note: the bundles are stored in the existing generic
// IntegrationConnection registry (connectorId `social_oauth_*`,
// credentialsEncrypted, status active/disconnected) because
// prisma/schema.prisma is frozen for this workstream. A dedicated
// SocialAccountConnection.tokenEncrypted column + a unique
// (userId, orgId, connectorId) constraint is the recommended
// follow-up schema addition (described in the W4-A report, not applied).
// ═══════════════════════════════════════════════════════════════════

import * as crypto from 'crypto';
import { db } from '@/lib/db';
import type { ProviderTokenBundle } from '@/lib/social/publishing/oauth';

const ENCRYPTION_KEY = process.env.GMAIL_ENCRYPTION_KEY || 'default-dev-key-change-in-production-32b!';
const ALGORITHM = 'aes-256-gcm';

/** IntegrationConnection.connectorId namespace for social OAuth bundles. */
export function socialConnectorId(platform: string): string {
  return `social_oauth_${platform}`;
}

function encrypt(text: string): string {
  const iv = crypto.randomBytes(16);
  const key = Buffer.from(ENCRYPTION_KEY.padEnd(32, '0').slice(0, 32));
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decrypt(encryptedText: string): string {
  const parts = encryptedText.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted text format');
  const iv = Buffer.from(parts[0], 'hex');
  const authTag = Buffer.from(parts[1], 'hex');
  const encrypted = parts[2];
  const key = Buffer.from(ENCRYPTION_KEY.padEnd(32, '0').slice(0, 32));
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/** Display-only token form (never the secret). */
export function maskTokenForDisplay(accessToken: string): string {
  if (accessToken.length <= 8) return '****';
  return `${accessToken.slice(0, 4)}…${accessToken.slice(-4)}`;
}

// ── Store / load / clear ───────────────────────────────────────────

/**
 * Persist (create or rotate) the encrypted OAuth token bundle for a
 * (userId, orgId, platform) scope. The credential hint is the masked
 * access-token prefix — enough for humans to distinguish grants,
// never enough to use one.
 */
export async function storeProviderToken(params: {
  userId: string;
  orgId: string | null;
  platform: string;
  bundle: ProviderTokenBundle;
}): Promise<void> {
  const connectorId = socialConnectorId(params.platform);
  const encrypted = encrypt(JSON.stringify(params.bundle));
  const config = JSON.stringify({
    platform: params.platform,
    scopes: params.bundle.scope,
    // Masked display hint — never the secret.
    tokenHint: maskTokenForDisplay(params.bundle.accessToken),
  });
  const existing = await db.integrationConnection.findFirst({
    where: { userId: params.userId, orgId: params.orgId ?? null, connectorId },
    select: { id: true },
  });
  if (existing) {
    await db.integrationConnection.update({
      where: { id: existing.id },
      data: {
        credentialsEncrypted: encrypted,
        status: 'active',
        config,
        lastHealth: JSON.stringify({ ok: true, checkedAt: new Date().toISOString() }),
      },
    });
    return;
  }
  await db.integrationConnection.create({
    data: {
      userId: params.userId,
      orgId: params.orgId ?? null,
      connectorId,
      name: `${params.platform === 'linkedin' ? 'LinkedIn' : 'Instagram'} OAuth connection`,
      status: 'active',
      credentialsEncrypted: encrypted,
      config,
      lastHealth: JSON.stringify({ ok: true, checkedAt: new Date().toISOString() }),
    },
  });
}

/**
 * Load + decrypt the stored token bundle. Returns null when absent.
 * Corrupt ciphertext is reported as a thrown-free null (treated as
 * no token — the caller then refuses honestly).
 */
export async function loadProviderToken(params: {
  userId: string;
  orgId: string | null;
  platform: string;
}): Promise<ProviderTokenBundle | null> {
  const row = await db.integrationConnection.findFirst({
    where: {
      userId: params.userId,
      orgId: params.orgId ?? null,
      connectorId: socialConnectorId(params.platform),
      status: 'active',
    },
    select: { credentialsEncrypted: true },
  });
  if (!row?.credentialsEncrypted) return null;
  try {
    const parsed = JSON.parse(decrypt(row.credentialsEncrypted)) as ProviderTokenBundle;
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Remove the stored token (disconnect/revocation path). Marks the
 * registry row disconnected + clears the encrypted credential.
 */
export async function clearProviderToken(params: {
  userId: string;
  orgId: string | null;
  platform: string;
}): Promise<void> {
  const connectorId = socialConnectorId(params.platform);
  await db.integrationConnection.updateMany({
    where: { userId: params.userId, orgId: params.orgId ?? null, connectorId },
    data: {
      status: 'disconnected',
      credentialsEncrypted: null,
      lastHealth: JSON.stringify({ ok: false, checkedAt: new Date().toISOString(), detail: 'disconnected' }),
    },
  });
}
