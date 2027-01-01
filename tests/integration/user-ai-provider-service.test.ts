import { afterAll, beforeAll, describe, expect, it, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import { db as prisma } from '@/lib/db';
import {
  connectUserAIProvider,
  disconnectUserAIProvider,
  listUserAIProviders,
  resolveProviderApiKey,
  isProviderAvailable,
  markProviderInvalid,
  markProviderValidated,
  updateUserAIRoutingPreferences,
  getUserAIRoutingPreferences,
  resolveDefaultAIProvider,
  ExplicitProviderUnavailableError,
} from '@/lib/ai/user-ai-provider-service';

// ─────────────────────────────────────────────────────────────────────
// Mandate 5.1 — Personal BYOK credential plane (real SQLite).
//
// Covers the W2-A contract directly at the service layer:
//   · masking       — the key never appears in stored hints, API-shaped
//                    rows, or audit events
//   · isolation     — user B can never resolve or list user A's key
//   · fail-closed   — inactive/invalid/corrupt/missing credentials never
//                    silently fall back to a platform env credential
//   · rotation race — validation/invalidation is pinned to the exact
//                    ciphertext version it applies to
// ─────────────────────────────────────────────────────────────────────

const USER_A = 'byok-user-a';
const USER_B = 'byok-user-b';
const KEY_A = 'sk-byok-user-a-key-000111';
const KEY_A2 = 'sk-byok-user-a-rotated-222';

async function connectActiveKey(userId: string, apiKey: string, provider: 'openai' | 'gemini' | 'deepseek' = 'openai') {
  await connectUserAIProvider({ userId, provider, apiKey });
  const row = await prisma.userAIProvider.findUniqueOrThrow({
    where: { userId_provider: { userId, provider } },
  });
  await markProviderValidated({
    userId,
    provider,
    credentialVersion: createHash('sha256').update(row.encryptedCredential).digest('hex'),
  });
  return row;
}

function versionOf(row: { encryptedCredential: string }) {
  return createHash('sha256').update(row.encryptedCredential).digest('hex');
}

beforeAll(async () => {
  await prisma.user.createMany({
    data: [
      { id: USER_A, email: 'byok-a@example.test', passwordHash: 'x' },
      { id: USER_B, email: 'byok-b@example.test', passwordHash: 'x' },
    ],
  });
});

afterAll(async () => {
  // Cascades remove userAIProvider / userSettings / auditLog rows.
  await prisma.user.deleteMany({ where: { id: { in: [USER_A, USER_B] } } });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('personal BYOK credential plane (real SQLite)', () => {
  it('stores the key encrypted, lists only masked hints, and never audits key material', async () => {
    await connectActiveKey(USER_A, KEY_A);

    const row = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });
    expect(row.encryptedCredential).not.toContain(KEY_A);
    expect(row.credentialHint).not.toContain(KEY_A);

    const listed = await listUserAIProviders(USER_A);
    expect(listed).toHaveLength(1);
    expect(listed[0].provider).toBe('openai');
    expect(listed[0].status).toBe('active');
    expect(JSON.stringify(listed)).not.toContain(KEY_A);

    // Every audit row ever written for this user must be key-free.
    const audits = await prisma.auditLog.findMany({
      where: { userId: USER_A, action: { startsWith: 'ai_provider_credential' } },
    });
    expect(audits.length).toBeGreaterThan(0);
    for (const audit of audits) {
      const blob = JSON.stringify(audit);
      expect(blob).not.toContain(KEY_A);
    }
  });

  it('isolates credentials between users (B never sees or resolves A\'s key)', async () => {
    // User B has no rows at all.
    const listedB = await listUserAIProviders(USER_B);
    expect(listedB).toHaveLength(0);

    // Without any credential for B (and no env key), resolution fails closed —
    // it must never return A's key.
    vi.stubEnv('OPENAI_API_KEY', '');
    await expect(resolveProviderApiKey(USER_B, 'openai')).rejects.toBeInstanceOf(
      ExplicitProviderUnavailableError,
    );

    // A resolves exactly A's own key.
    const resolvedA = await resolveProviderApiKey(USER_A, 'openai');
    expect(resolvedA.apiKey).toBe(KEY_A);
    expect(resolvedA.source).toBe('user');

    // A saved row for A never satisfies a resolve call for B.
    const availabilityB = await isProviderAvailable(USER_B, 'openai');
    expect(availabilityB).toEqual({ available: false, source: 'none' });

    // B's own connect overwrites nothing of A's.
    await connectActiveKey(USER_B, 'sk-byok-user-b-key-333444');
    const [rowA, rowB] = await Promise.all([
      prisma.userAIProvider.findUniqueOrThrow({
        where: { userId_provider: { userId: USER_A, provider: 'openai' } },
      }),
      prisma.userAIProvider.findUniqueOrThrow({
        where: { userId_provider: { userId: USER_B, provider: 'openai' } },
      }),
    ]);
    expect(rowA.encryptedCredential).not.toBe(rowB.encryptedCredential);
    const resolvedB = await resolveProviderApiKey(USER_B, 'openai');
    expect(resolvedB.apiKey).toBe('sk-byok-user-b-key-333444');
  });

  it('stores new credentials inactive and fails closed until validation succeeds', async () => {
    await connectUserAIProvider({ userId: USER_A, provider: 'anthropic', apiKey: 'sk-ant-byok-pending-99' });
    const row = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'anthropic' } },
    });
    expect(row.status).toBe('inactive');

    // Even with a platform env key available, the saved-but-unvalidated BYOK
    // row is authoritative and must NOT silently pay with the platform key.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-platform-env-anthropic');
    await expect(resolveProviderApiKey(USER_A, 'anthropic')).rejects.toThrow(/inactive/i);
    const availability = await isProviderAvailable(USER_A, 'anthropic');
    expect(availability).toEqual({ available: false, source: 'none' });

    // After explicit validation the same call resolves the user key.
    await markProviderValidated({
      userId: USER_A,
      provider: 'anthropic',
      credentialVersion: versionOf(row),
    });
    const resolved = await resolveProviderApiKey(USER_A, 'anthropic');
    expect(resolved.apiKey).toBe('sk-ant-byok-pending-99');
    expect(resolved.source).toBe('user');
  });

  it('fails closed on an invalid credential instead of using the platform env key', async () => {
    vi.stubEnv('GEMINI_API_KEY', 'sk-platform-env-gemini');
    await connectActiveKey(USER_A, 'sk-gemini-byok-user-a-555', 'gemini');
    await markProviderInvalid({
      userId: USER_A,
      provider: 'gemini',
      error: 'HTTP 401: provider rejected the key',
    });
    const row = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'gemini' } },
    });
    expect(row.status).toBe('invalid');

    await expect(resolveProviderApiKey(USER_A, 'gemini')).rejects.toThrow(/invalid/i);
    const availability = await isProviderAvailable(USER_A, 'gemini');
    expect(availability).toEqual({ available: false, source: 'none' });
  });

  it('fails closed when the stored ciphertext cannot be decrypted', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-platform-env-deepseek');
    await connectActiveKey(USER_A, 'sk-deepseek-byok-user-a-777', 'deepseek');
    await prisma.userAIProvider.update({
      where: { userId_provider: { userId: USER_A, provider: 'deepseek' } },
      data: { encryptedCredential: 'not-a-valid-encrypted-payload' },
    });
    await expect(resolveProviderApiKey(USER_A, 'deepseek')).rejects.toThrow(/cannot be decrypted/i);
  });

  it('pins validation and invalidation to the exact ciphertext version (rotation race)', async () => {
    await connectActiveKey(USER_A, KEY_A);
    const first = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });

    // Rotate the key while an in-flight validation is about to land.
    await connectUserAIProvider({ userId: USER_A, provider: 'openai', apiKey: KEY_A2 });
    const rotated = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });
    expect(rotated.status).toBe('inactive'); // rotation resets to unvalidated

    // The stale validation result must NOT activate the new key.
    await markProviderValidated({
      userId: USER_A,
      provider: 'openai',
      credentialVersion: versionOf(first),
    });
    const afterStaleValidation = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });
    expect(afterStaleValidation.status).toBe('inactive');

    // Correct version activates.
    await markProviderValidated({
      userId: USER_A,
      provider: 'openai',
      credentialVersion: versionOf(rotated),
    });
    const active = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });
    expect(active.status).toBe('active');

    // A stale invalidation (old version) must not invalidate the new key.
    await markProviderInvalid({
      userId: USER_A,
      provider: 'openai',
      error: 'late 401 from the previous key',
      credentialVersion: versionOf(first),
    });
    const stillActive = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_A, provider: 'openai' } },
    });
    expect(stillActive.status).toBe('active');
  });

  it('sanitizes provider diagnostics persisted on invalidation', async () => {
    await connectActiveKey(USER_B, 'sk-byok-user-b-diag-888');
    const current = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_B, provider: 'openai' } },
    });
    const leaked = 'HTTP 401 {"error":"invalid api_key","echo":"Authorization: Bearer sk-byok-user-b-diag-888"}';
    await markProviderInvalid({
      userId: USER_B,
      provider: 'openai',
      error: leaked,
      credentialVersion: versionOf(current),
    });
    const row = await prisma.userAIProvider.findUniqueOrThrow({
      where: { userId_provider: { userId: USER_B, provider: 'openai' } },
    });
    expect(row.lastValidationError).not.toContain('sk-byok-user-b-diag-888');
    expect(row.lastValidationError).toContain('401');
  });

  it('rejects BYOK for the platform SDK gateway (z-ai)', async () => {
    await expect(
      connectUserAIProvider({ userId: USER_A, provider: 'z-ai', apiKey: 'sk-anything-at-all-1' }),
    ).rejects.toThrow(/Z-AI is a platform SDK gateway/i);
  });

  it('gates BYOK routing mode on an active, decryptable personal credential', async () => {
    // No openai row yet for USER_B at this point? USER_B connected openai in
    // the isolation test (active). Remove it to test the gate honestly.
    await disconnectUserAIProvider({ userId: USER_B, provider: 'openai' });
    await expect(
      updateUserAIRoutingPreferences({ userId: USER_B, mode: 'byok', defaultProvider: 'openai' }),
    ).rejects.toThrow(/not active and validated/i);

    await connectActiveKey(USER_B, 'sk-byok-user-b-mode-999');
    const prefs = await updateUserAIRoutingPreferences({
      userId: USER_B,
      mode: 'byok',
      defaultProvider: 'openai',
      defaultModel: 'gpt-4o-mini',
    });
    expect(prefs).toMatchObject({ mode: 'byok', defaultProvider: 'openai', defaultModel: 'gpt-4o-mini' });
    expect(await getUserAIRoutingPreferences(USER_B)).toMatchObject({ mode: 'byok' });

    // BYOK default resolution returns only the user's own key.
    const resolved = await resolveDefaultAIProvider(USER_B);
    expect(resolved.provider).toBe('openai');
    expect(resolved.credential).toBe('sk-byok-user-b-mode-999');
    expect(resolved.source).toBe('user');

    // A user with no preferences keeps the managed default and no credential.
    const managed = await resolveDefaultAIProvider(USER_A);
    expect(managed.provider).toBe('z-ai');
    expect(managed.source).toBe('managed');
    expect(managed.credential).toBeUndefined();

    // BYOK mode blocks platform-env fallback for providers without a row.
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-platform-env-anthropic');
    await expect(resolveProviderApiKey(USER_B, 'anthropic')).rejects.toBeInstanceOf(
      ExplicitProviderUnavailableError,
    );
  });

  it('disconnect deletes the credential and its audit is written atomically', async () => {
    const auditedBefore = await prisma.auditLog.count({
      where: { userId: USER_A, action: 'ai_provider_credential_disconnected' },
    });
    const result = await disconnectUserAIProvider({ userId: USER_A, provider: 'anthropic' });
    expect(result.disconnected).toBe(true);
    const row = await prisma.userAIProvider.findUnique({
      where: { userId_provider: { userId: USER_A, provider: 'anthropic' } },
    });
    expect(row).toBeNull();
    const auditedAfter = await prisma.auditLog.count({
      where: { userId: USER_A, action: 'ai_provider_credential_disconnected' },
    });
    expect(auditedAfter).toBe(auditedBefore + 1);

    // Idempotent: a second disconnect reports false, writes no audit row.
    const second = await disconnectUserAIProvider({ userId: USER_A, provider: 'anthropic' });
    expect(second.disconnected).toBe(false);
    expect(
      await prisma.auditLog.count({ where: { userId: USER_A, action: 'ai_provider_credential_disconnected' } }),
    ).toBe(auditedAfter);
  });
});
