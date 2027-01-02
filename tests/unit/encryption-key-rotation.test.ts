// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Encryption Key Lifecycle Tests (Mandate 5.6 — W2-C)
//
// Covers:
//   1. Round-trip encrypt/decrypt (legacy v1 + versioned v2 envelopes).
//   2. Old-key ciphertext decrypts after rotation (legacy fallback,
//      mixed-version reads).
//   3. Re-encryption migration converts rows across all credential
//      surfaces and verifies decryptability before write-back.
//   4. Failed migration batch leaves rows decryptable under the OLD key
//      (per-batch rollback) and recovery is idempotent.
//   5. Rotation + migration events are audited via atomic-audit.
//   6. No plaintext / key material in audit payloads, progress or logs.
//
// Fully-mocked Prisma (follows tests/unit/atomic-audit.test.ts
// conventions — the real DB is NEVER touched). $transaction models
// Prisma rollback semantics via snapshot/restore.
// ═══════════════════════════════════════════════════════════════════

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';

const K1_HEX = 'a1'.repeat(32); // legacy key material
const K2_HEX = 'b2'.repeat(32); // rotation target
const K3_HEX = 'c3'.repeat(32);

const SECRET_USER = 'sk-secret-user-alpha-1234567890';
const SECRET_WORKSPACE = 'sk-secret-ws-beta-9876543210';
const SECRET_CONNECTED = '{"password":"sk-secret-conn-gamma-555555"}';
const SECRET_INTEGRATION = 'sk-secret-integ-delta-4444444444';
const ALL_SECRETS = [SECRET_USER, SECRET_WORKSPACE, SECRET_CONNECTED, SECRET_INTEGRATION];

// ─── Fully-mocked Prisma with rollback-safe $transaction ─────────────

const harness = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const SURFACES = [
    'userAIProvider',
    'workspaceProviderCredential',
    'connectedAccount',
    'integrationConnection',
  ] as const;
  const store: Record<string, Row[]> = {
    userAIProvider: [],
    workspaceProviderCredential: [],
    connectedAccount: [],
    integrationConnection: [],
    auditLog: [],
  };

  function makeModel(name: string) {
    return {
      async findMany(args: {
        take?: number;
        skip?: number;
        cursor?: { id: string };
      }) {
        let rows = [...store[name]].sort((a, b) =>
          String(a.id).localeCompare(String(b.id))
        );
        if (args?.cursor?.id) {
          const idx = rows.findIndex((r) => r.id === args.cursor!.id);
          rows = idx >= 0 ? rows.slice(idx + (args.skip ?? 0)) : [];
        } else if (args?.skip) {
          rows = rows.slice(args.skip);
        }
        if (args?.take) rows = rows.slice(0, args.take);
        return rows;
      },
      async update({ where, data }: { where: { id: string }; data: Row }) {
        const row = store[name].find((r) => r.id === where.id);
        if (!row) throw new Error(`Record not found: ${where.id}`);
        Object.assign(row, data);
        return row;
      },
    };
  }

  const db = {
    userAIProvider: makeModel('userAIProvider'),
    workspaceProviderCredential: makeModel('workspaceProviderCredential'),
    connectedAccount: makeModel('connectedAccount'),
    integrationConnection: makeModel('integrationConnection'),
    auditLog: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        const row = { id: `audit-${store.auditLog.length + 1}`, ...data };
        store.auditLog.push(row);
        return row;
      }),
    },
    // Interactive-transaction proxy with rollback semantics: snapshot the
    // tables, run the callback against this same mock client, and restore
    // the snapshot when the callback rejects (modelling Prisma rollback).
    async $transaction(fn: (tx: unknown) => Promise<unknown>) {
      const snapshot = JSON.stringify(SURFACES.map((s) => store[s]));
      try {
        return await fn(db);
      } catch (error) {
        const restored = JSON.parse(snapshot) as Row[][];
        SURFACES.forEach((s, i) => {
          store[s] = restored[i];
        });
        throw error;
      }
    },
  };
  return { db, store, SURFACES };
});

vi.mock('@/lib/db', () => ({ db: harness.db }));

// ─── Imports (after mocks) ───────────────────────────────────────────

import {
  LEGACY_KEY_VERSION,
  canDecrypt,
  clearRuntimeKeyVersions,
  decryptCredential,
  encryptCredential,
  encryptCredentialWithKeyVersion,
  getCiphertextKeyVersion,
  getCurrentKeyVersion,
  keyVersionFingerprint,
  listConfiguredKeyVersions,
  registerKeyVersion,
  resetActiveKeyVersionOverride,
  setActiveKeyVersion,
} from '@/lib/crypto/encryption';
import {
  migrateCredentialsToKeyVersion,
  rotateCredentialEncryptionKey,
  verifyCredentialKeyMigration,
} from '@/lib/security/key-rotation';

// ─── Fixtures ───────────────────────────────────────────────────────

interface SeededRow {
  id: string;
  model: (typeof harness.SURFACES)[number];
  field: 'encryptedCredential' | 'credentialsEncrypted';
  value: string | null;
}

function seed(rows: SeededRow[]): void {
  for (const surface of harness.SURFACES) harness.store[surface] = [];
  harness.store.auditLog = [];
  for (const row of rows) {
    harness.store[row.model].push({ id: row.id, [row.field]: row.value });
  }
}

function fullLegacySeed(): SeededRow[] {
  return [
    { id: 'uap-1', model: 'userAIProvider', field: 'encryptedCredential', value: encryptCredential(SECRET_USER) },
    { id: 'uap-2', model: 'userAIProvider', field: 'encryptedCredential', value: encryptCredential(`${SECRET_USER}-second`) },
    { id: 'wpc-1', model: 'workspaceProviderCredential', field: 'encryptedCredential', value: encryptCredential(SECRET_WORKSPACE) },
    { id: 'conn-1', model: 'connectedAccount', field: 'credentialsEncrypted', value: encryptCredential(SECRET_CONNECTED) },
    { id: 'conn-2', model: 'connectedAccount', field: 'credentialsEncrypted', value: null },
    { id: 'integ-1', model: 'integrationConnection', field: 'credentialsEncrypted', value: encryptCredential(SECRET_INTEGRATION) },
  ];
}

function storedValue(rowId: string): string | null {
  for (const surface of harness.SURFACES) {
    const row = harness.store[surface].find((r) => r.id === rowId);
    if (row) {
      return ((row.encryptedCredential ?? row.credentialsEncrypted) as string | null) ?? null;
    }
  }
  throw new Error(`row ${rowId} not found`);
}

const originalEnv = {
  USER_AI_PROVIDER_ENCRYPTION_KEY: process.env.USER_AI_PROVIDER_ENCRYPTION_KEY,
  USER_AI_PROVIDER_ENCRYPTION_KEYS: process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS,
  USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION: process.env.USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION,
};

let consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

function attachConsoleSpies(): void {
  consoleSpies = [
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
}

beforeEach(() => {
  process.env.USER_AI_PROVIDER_ENCRYPTION_KEY = K1_HEX;
  delete process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS;
  delete process.env.USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION;
  resetActiveKeyVersionOverride();
  clearRuntimeKeyVersions();
  seed(fullLegacySeed());
  harness.db.auditLog.create.mockReset();
  harness.db.auditLog.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    const row = { id: `audit-${harness.store.auditLog.length + 1}`, ...data };
    harness.store.auditLog.push(row);
    return row;
  });
  attachConsoleSpies();
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  consoleSpies.forEach((spy) => spy.mockRestore());
  vi.restoreAllMocks();
});

// ─── 1. Key versioning: round-trips ──────────────────────────────────

describe('encryption lib — key versioning', () => {
  it('round-trips under the legacy v1 envelope by default (backward compatible)', () => {
    const encrypted = encryptCredential(SECRET_USER);
    expect(encrypted).toMatch(/^v1:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    expect(decryptCredential(encrypted)).toBe(SECRET_USER);
    expect(getCiphertextKeyVersion(encrypted)).toBe(LEGACY_KEY_VERSION);
    expect(getCurrentKeyVersion()).toBe(LEGACY_KEY_VERSION);
  });

  it('round-trips under a versioned v2 envelope after registering a new key', () => {
    registerKeyVersion('k2', K2_HEX);
    setActiveKeyVersion('k2');
    const encrypted = encryptCredential(SECRET_USER);
    expect(encrypted).toMatch(/^v2:k2:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    expect(decryptCredential(encrypted)).toBe(SECRET_USER);
    expect(getCiphertextKeyVersion(encrypted)).toBe('k2');
    expect(getCurrentKeyVersion()).toBe('k2');
  });

  it('old-key (legacy) ciphertext still decrypts after rotation — mixed-version reads', () => {
    const legacyCiphertext = encryptCredential(SECRET_USER); // under k1
    registerKeyVersion('k2', K2_HEX);
    setActiveKeyVersion('k2');
    const newCiphertext = encryptCredential(SECRET_WORKSPACE); // under k2
    // Both decrypt transparently in the same process/database state.
    expect(decryptCredential(legacyCiphertext)).toBe(SECRET_USER);
    expect(canDecrypt(legacyCiphertext)).toBe(true);
    expect(decryptCredential(newCiphertext)).toBe(SECRET_WORKSPACE);
    expect(canDecrypt(newCiphertext)).toBe(true);
  });

  it('ciphertext under an unconfigured version fails closed (no silent fallback key)', () => {
    registerKeyVersion('k2', K2_HEX);
    const encrypted = encryptCredentialWithKeyVersion(SECRET_USER, 'k2');
    const tamperedVersion = encrypted.replace('v2:k2:', 'v2:k9:');
    expect(() => decryptCredential(tamperedVersion)).toThrow(/not configured/);
    expect(canDecrypt(tamperedVersion)).toBe(false);
  });

  it('tampered versioned ciphertext fails authentication', () => {
    registerKeyVersion('k2', K2_HEX);
    const encrypted = encryptCredentialWithKeyVersion(SECRET_USER, 'k2');
    const parts = encrypted.split(':');
    const last = parts[4];
    const flipped = `${last.slice(0, -2)}${last.slice(-2) === '00' ? '11' : '00'}`;
    const tampered = [...parts.slice(0, 4), flipped].join(':');
    expect(() => decryptCredential(tampered)).toThrow();
    expect(canDecrypt(tampered)).toBe(false);
  });

  it('registerKeyVersion rejects malformed material and legacy-version override', () => {
    expect(() => registerKeyVersion('k2', 'not-hex')).toThrow(/64-char hex/);
    expect(() => registerKeyVersion(LEGACY_KEY_VERSION, K2_HEX)).toThrow(/reserved/);
  });

  it('listConfiguredKeyVersions exposes masked fingerprints only, never key material', () => {
    registerKeyVersion('k2', K2_HEX);
    const listed = listConfiguredKeyVersions();
    expect(listed.map((v) => v.version)).toEqual(['k1', 'k2']);
    for (const { fingerprint } of listed) {
      expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
      expect(fingerprint).not.toContain(K1_HEX);
      expect(fingerprint).not.toContain(K2_HEX);
    }
    expect(keyVersionFingerprint('k2')).toMatch(/^[0-9a-f]{12}$/);
  });
});

// ─── 2. Re-encryption migration ─────────────────────────────────────

describe('credential re-encryption migration', () => {
  it('converts all stale rows to the target key version and verifies decryptability', async () => {
    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    const report = await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });

    expect(report.ok).toBe(true);
    expect(report.verification.complete).toBe(true);
    expect(report.verification.staleCount).toBe(0);
    // Every non-null row is now on v2:k2 and decrypts to the SAME plaintext.
    for (const id of ['uap-1', 'uap-2', 'wpc-1', 'conn-1', 'integ-1']) {
      const value = storedValue(id);
      expect(value).toMatch(/^v2:k2:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
      expect(decryptCredential(value as string)).toBe(
        { 'uap-1': SECRET_USER, 'uap-2': `${SECRET_USER}-second`, 'wpc-1': SECRET_WORKSPACE, 'conn-1': SECRET_CONNECTED, 'integ-1': SECRET_INTEGRATION }[id]
      );
    }
    // Nullable surface with no credential stays null (untouched).
    expect(storedValue('conn-2')).toBeNull();
    const userSurface = report.surfaces.find((s) => s.surface === 'userAIProvider');
    expect(userSurface?.migrated).toBe(2);
    expect(userSurface?.skipped).toBe(0);
    expect(userSurface?.fromKeyVersions).toEqual({ k1: 2 });
  });

  it('is idempotent — already-migrated rows are skipped on re-run', async () => {
    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });
    const before = storedValue('uap-1');
    const second = await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });
    expect(second.ok).toBe(true);
    expect(second.surfaces.reduce((sum, s) => sum + s.migrated, 0)).toBe(0);
    expect(storedValue('uap-1')).toBe(before); // untouched
  });

  it('failed migration batch leaves rows decryptable under the OLD key, and re-run recovers', async () => {
    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    // The mandatory audit write fails → withAtomicAudit rolls the batch
    // (row updates + audit) back together.
    harness.db.auditLog.create.mockRejectedValueOnce(new Error('audit write failed'));

    const report = await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });
    expect(report.ok).toBe(false);
    // The rolled-back batch (userAIProvider was first) keeps its rows on
    // the OLD key — still decryptable under the legacy key.
    expect(storedValue('uap-1')).toMatch(/^v1:/);
    expect(decryptCredential(storedValue('uap-1') as string)).toBe(SECRET_USER);
    expect(storedValue('uap-2')).toMatch(/^v1:/);
    expect(decryptCredential(storedValue('uap-2') as string)).toBe(`${SECRET_USER}-second`);
    // Per-batch isolation: the OTHER surfaces' batches still committed.
    expect(storedValue('wpc-1')).toMatch(/^v2:k2:/);
    expect(decryptCredential(storedValue('wpc-1') as string)).toBe(SECRET_WORKSPACE);
    // Verification sees the rolled-back rows as stale → not complete.
    expect(report.verification.staleCount).toBeGreaterThanOrEqual(2);
    expect(report.verification.complete).toBe(false);

    // Recovery: re-run with a healthy audit log — migration completes.
    const recovery = await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });
    expect(recovery.ok).toBe(true);
    expect(storedValue('uap-1')).toMatch(/^v2:k2:/);
    expect(decryptCredential(storedValue('uap-1') as string)).toBe(SECRET_USER);
  });

  it('corrupt ciphertext rows are never overwritten and are reported', async () => {
    seed([
      { id: 'uap-1', model: 'userAIProvider', field: 'encryptedCredential', value: 'garbage-not-a-ciphertext' },
    ]);
    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    const report = await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });
    expect(report.ok).toBe(false);
    expect(storedValue('uap-1')).toBe('garbage-not-a-ciphertext'); // untouched
    expect(report.surfaces[0].failures[0]).toMatchObject({ rowId: 'uap-1' });
    expect(report.verification.undecryptableCount).toBe(1);
  });

  it('reports progress per batch with counts only', async () => {
    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    const events: unknown[] = [];
    await migrateCredentialsToKeyVersion({
      actorId: 'admin-1',
      targetKeyVersion: 'k2',
      batchSize: 1,
      onProgress: (p) => events.push(p),
    });
    const userEvents = events.filter(
      (e) => (e as { surface: string }).surface === 'userAIProvider'
    ) as Array<{ phase: string; migrated: number; scanned: number }>;
    expect(userEvents.length).toBeGreaterThanOrEqual(2);
    expect(userEvents.every((e) => e.phase === 'migrating')).toBe(true);
    expect(userEvents[userEvents.length - 1].migrated).toBe(2);
    expect(userEvents[userEvents.length - 1].scanned).toBe(2);
    for (const event of events) {
      const serialized = JSON.stringify(event);
      for (const secret of ALL_SECRETS) expect(serialized).not.toContain(secret);
    }
  });

  it('throws fast when the target key version is not configured', async () => {
    await expect(
      migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k9' })
    ).rejects.toThrow(/not configured/);
    // No rows touched.
    expect(storedValue('uap-1')).toMatch(/^v1:/);
  });
});

// ─── 3. Rotation routine ─────────────────────────────────────────────

describe('rotateCredentialEncryptionKey — safe one-call rotation', () => {
  it('registers the key, migrates, verifies, and switches the active version', async () => {
    const legacyCiphertext = encryptCredential(SECRET_USER); // under k1
    const report = await rotateCredentialEncryptionKey({
      actorId: 'admin-1',
      newKeyHex: K2_HEX,
      targetKeyVersion: 'k2',
    });

    expect(report.ok).toBe(true);
    expect(report.verification.complete).toBe(true);
    expect(getCurrentKeyVersion()).toBe('k2');
    // New writes use the new key; old ciphertexts still decrypt (legacy fallback).
    expect(encryptCredential('sk-new-write')).toMatch(/^v2:k2:/);
    expect(decryptCredential(legacyCiphertext)).toBe(SECRET_USER);
    // Old key material is never deleted: k1 remains resolvable.
    expect(report.keyFingerprints[LEGACY_KEY_VERSION]).toMatch(/^[0-9a-f]{12}$/);
    expect(report.legacyKeyStillRequired).toBe(true);
    expect(report.nextSteps.join(' ')).toMatch(/KEEP the legacy key configured/);
    // All rows converted and decryptable.
    for (const id of ['uap-1', 'uap-2', 'wpc-1', 'conn-1', 'integ-1']) {
      expect(storedValue(id)).toMatch(/^v2:k2:/);
      expect(canDecrypt(storedValue(id) as string)).toBe(true);
    }
  });

  it('refuses to rotate onto the legacy version or with malformed key material', async () => {
    await expect(
      rotateCredentialEncryptionKey({ actorId: 'admin-1', newKeyHex: K2_HEX, targetKeyVersion: LEGACY_KEY_VERSION })
    ).rejects.toThrow(/cannot be the legacy/);
    await expect(
      rotateCredentialEncryptionKey({ actorId: 'admin-1', newKeyHex: 'zz' })
    ).rejects.toThrow(/64-char hex/);
    // Nothing happened to the data.
    expect(storedValue('uap-1')).toMatch(/^v1:/);
    expect(getCurrentKeyVersion()).toBe(LEGACY_KEY_VERSION);
  });

  it('does NOT switch the active version when the migration is not fully verified', async () => {
    seed([
      { id: 'uap-1', model: 'userAIProvider', field: 'encryptedCredential', value: 'garbage-not-a-ciphertext' },
    ]);
    const report = await rotateCredentialEncryptionKey({
      actorId: 'admin-1',
      newKeyHex: K3_HEX,
      targetKeyVersion: 'k3',
    });
    expect(report.ok).toBe(false);
    expect(getCurrentKeyVersion()).toBe(LEGACY_KEY_VERSION); // unchanged
    expect(report.legacyKeyStillRequired).toBe(true);
  });
});

// ─── 4. Auditability + plaintext protection ──────────────────────────

describe('audit + plaintext protection', () => {
  it('records rotation and migration events via atomic-audit with atomic metadata', async () => {
    const report = await rotateCredentialEncryptionKey({
      actorId: 'admin-1',
      newKeyHex: K2_HEX,
      targetKeyVersion: 'k2',
    });
    expect(report.auditLogIds.length).toBeGreaterThan(0);

    const actions = harness.db.auditLog.create.mock.calls.map(
      (call) => (call[0] as { data: { action: string } }).data.action
    );
    expect(actions).toContain('encryption_key_migration_batch');
    expect(actions).toContain('encryption_key_migration_completed');
    expect(actions).toContain('encryption_key_rotation_completed');

    // Atomic envelope marker written by buildAuditCreateData (Mandate 4.3).
    for (const call of harness.db.auditLog.create.mock.calls) {
      const metadata = JSON.parse((call[0] as { data: { metadata: string } }).data.metadata);
      expect(metadata.__audit.atomic).toBe(true);
    }

    // The rotation completion row is CRITICAL-severity and outcome-tagged.
    const rotationRow = harness.db.auditLog.create.mock.calls
      .map((call) => (call[0] as { data: Record<string, unknown> }).data)
      .find((data) => data.action === 'encryption_key_rotation_completed');
    expect(JSON.parse(String(rotationRow?.metadata)).__audit.severity).toBe('CRITICAL');
    expect(JSON.parse(String(rotationRow?.metadata)).keyRotation).toBe(true);
  });

  it('never leaks plaintext or key material into audit payloads, progress, or logs', async () => {
    const progressEvents: unknown[] = [];
    const report = await rotateCredentialEncryptionKey({
      actorId: 'admin-1',
      newKeyHex: K2_HEX,
      targetKeyVersion: 'k2',
      onProgress: (p) => progressEvents.push(p),
    });
    expect(report.ok).toBe(true);

    const sensitiveStrings = [...ALL_SECRETS, K1_HEX, K2_HEX, K3_HEX];

    // 1. Audit payloads (create args, serialized).
    for (const call of harness.db.auditLog.create.mock.calls) {
      const serialized = JSON.stringify(call[0]);
      for (const secret of sensitiveStrings) expect(serialized).not.toContain(secret);
    }
    // 2. Stored audit rows.
    for (const row of harness.store.auditLog) {
      const serialized = JSON.stringify(row);
      for (const secret of sensitiveStrings) expect(serialized).not.toContain(secret);
    }
    // 3. Progress reporting.
    for (const event of progressEvents) {
      const serialized = JSON.stringify(event);
      for (const secret of sensitiveStrings) expect(serialized).not.toContain(secret);
    }
    // 4. The rotation report itself.
    const reportSerialized = JSON.stringify(report);
    for (const secret of sensitiveStrings) expect(reportSerialized).not.toContain(secret);
    // 5. Console output (log/warn/error).
    for (const spy of consoleSpies) {
      for (const call of spy.mock.calls) {
        const serialized = JSON.stringify(call);
        for (const secret of sensitiveStrings) expect(serialized).not.toContain(secret);
      }
    }
  });

  it('masked fingerprints are stable, derived, and safe to display', async () => {
    const report = await rotateCredentialEncryptionKey({
      actorId: 'admin-1',
      newKeyHex: K2_HEX,
      targetKeyVersion: 'k2',
    });
    const manual = crypto.createHash('sha256').update(Buffer.from(K2_HEX, 'hex')).digest('hex').slice(0, 12);
    expect(report.keyFingerprints['k2']).toBe(manual);
    expect(manual.length).toBe(12); // far too short to recover 256-bit material
  });
});

// ─── 5. Standalone verification gate ─────────────────────────────────

describe('verifyCredentialKeyMigration — retirement gate', () => {
  it('reports stale and undecryptable rows before migration', async () => {
    const before = await verifyCredentialKeyMigration({ targetKeyVersion: 'k2' });
    expect(before.complete).toBe(false);
    expect(before.staleCount).toBe(5); // all seeded non-null rows are k1
    expect(before.bySurface.userAIProvider).toEqual({ scanned: 2, onTargetVersion: 0, stale: 2, undecryptable: 0 });

    process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS = JSON.stringify({ k2: K2_HEX });
    await migrateCredentialsToKeyVersion({ actorId: 'admin-1', targetKeyVersion: 'k2' });

    const after = await verifyCredentialKeyMigration({ targetKeyVersion: 'k2' });
    expect(after.complete).toBe(true);
    expect(after.onTargetVersion).toBe(5);
    expect(after.staleCount).toBe(0);
    expect(after.undecryptableCount).toBe(0);
  });
});
