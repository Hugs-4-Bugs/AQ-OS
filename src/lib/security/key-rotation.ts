// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Encryption Key Rotation & Credential Re-Encryption
// Mandate 5.6 — W2-C (key lifecycle)
//
// PURPOSE
//   Safe, additive, backward-compatible rotation of the credential
//   encryption key (src/lib/crypto/encryption.ts, AES-256-GCM):
//     • rotateCredentialEncryptionKey()  — one-call safe rotation.
//     • migrateCredentialsToKeyVersion() — batched re-encryption of ALL
//       stored credential rows to a target key version, with
//       verify-before-write and per-batch transactions.
//     • verifyCredentialKeyMigration()   — post-migration verification
//       pass (gate for retiring legacy key material).
//
// CREDIT SURFACES (every table encrypted with encryptCredential):
//     UserAIProvider.encryptedCredential
//     WorkspaceProviderCredential.encryptedCredential
//     ConnectedAccount.credentialsEncrypted (nullable)
//     IntegrationConnection.credentialsEncrypted (nullable)
//
// SAFETY CONTRACT (binding — see AGENTS.md: never delete old key
// material before migration is verified complete and recoverable):
//   1. Old key material is NEVER deleted, disabled or overwritten by
//      code. The legacy key ("k1", USER_AI_PROVIDER_ENCRYPTION_KEY)
//      remains configured and resolvable so legacy fallback reads keep
//      working. Retiring a key is an explicit operator env change, only
//      after verifyCredentialKeyMigration() reports zero stale rows.
//   2. Every re-encrypted row is verified (decrypt round-trip equality)
//      BEFORE it is written back. A row that cannot be decrypted is left
//      byte-for-byte untouched and reported — never corrupted.
//   3. Migration is transactional PER BATCH: the row updates and the
//      mandatory audit event commit together (withAtomicAudit) or roll
//      back together. A failed batch leaves its rows on the OLD key —
//      still decryptable via the legacy fallback read path.
//   4. Mixed-version reads are transparent: decryptCredential() handles
//      legacy ("v1:…") and versioned ("v2:<kv>:…") envelopes, so a
//      partially migrated database stays fully operational.
//   5. Recovery strategy: the routine is idempotent — re-running it only
//      processes rows whose ciphertext is not yet on the target key
//      version. After any failure, re-run until the report is ok and
//      verification is complete. No manual data repair is required.
//   6. Plaintext protection: no code path logs, audits, returns or
//      reports credential plaintext or key material — only counts, row
//      ids, key-version ids and masked key fingerprints.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';
import { withAtomicAudit, appendAuditEventInTx } from '@/lib/security/atomic-audit';
import {
  LEGACY_KEY_VERSION,
  canDecrypt,
  decryptCredential,
  encryptCredentialWithKeyVersion,
  getCiphertextKeyVersion,
  getCurrentKeyVersion,
  isKeyVersionConfigured,
  keyVersionFingerprint,
  registerKeyVersion,
  setActiveKeyVersion,
} from '@/lib/crypto/encryption';

// ─── Surface registry ───────────────────────────────────────────────

/**
 * Every credential storage surface that uses encryptCredential().
 * `field` is nullable on ConnectedAccount/IntegrationConnection.
 */
export const CREDENTIAL_SURFACES = [
  { name: 'userAIProvider', model: 'userAIProvider', field: 'encryptedCredential' },
  { name: 'workspaceProviderCredential', model: 'workspaceProviderCredential', field: 'encryptedCredential' },
  { name: 'connectedAccount', model: 'connectedAccount', field: 'credentialsEncrypted' },
  { name: 'integrationConnection', model: 'integrationConnection', field: 'credentialsEncrypted' },
] as const;

export type CredentialSurfaceName = (typeof CREDENTIAL_SURFACES)[number]['name'];

export interface ReEncryptionProgress {
  surface: string;
  phase: 'migrating' | 'verifying';
  batchIndex: number;
  scanned: number;
  migrated: number;
  skipped: number;
  failed: number;
}

export interface SurfaceMigrationReport {
  surface: string;
  scanned: number;
  migrated: number;
  /** Null/empty credentials + rows already on the target key version. */
  skipped: number;
  failed: number;
  /** Row ids + masked failure reasons (never plaintext, never key material). */
  failures: { rowId: string; reason: string }[];
  /** Key-version distribution found before migration (audit insight). */
  fromKeyVersions: Record<string, number>;
}

export interface MigrationVerification {
  /** True only when every non-empty ciphertext decrypts AND is on the target version. */
  complete: boolean;
  scanned: number;
  onTargetVersion: number;
  staleCount: number;
  undecryptableCount: number;
  bySurface: Record<string, { scanned: number; onTargetVersion: number; stale: number; undecryptable: number }>;
}

export interface RotationReport {
  /** True when every requested surface completed with zero row/batch failures. */
  ok: boolean;
  targetKeyVersion: string;
  surfaces: SurfaceMigrationReport[];
  verification: MigrationVerification;
  /**
   * True while ANY ciphertext may still require the legacy key.
   * While true, the legacy key MUST stay configured (never removed).
   */
  legacyKeyStillRequired: boolean;
  /** Masked fingerprints only — never key material. */
  keyFingerprints: Record<string, string>;
  auditLogIds: string[];
  /** Operator guidance; retirement of old key material is manual + gated. */
  nextSteps: string[];
}

// ─── Prisma access helpers (structural, mock-friendly) ───────────────

interface CredentialRow {
  id: string;
  encryptedCredential?: string | null;
  credentialsEncrypted?: string | null;
}

interface MinimalModel {
  findMany: (args: unknown) => Promise<CredentialRow[]>;
  update: (args: unknown) => Promise<unknown>;
}

function model(client: unknown, name: string): MinimalModel {
  const m = (client as Record<string, unknown>)[name] as MinimalModel | undefined;
  if (!m || typeof m.findMany !== 'function' || typeof m.update !== 'function') {
    throw new Error(`key-rotation: Prisma model '${name}' is unavailable`);
  }
  return m;
}

/** Cursor-paginated scan of a surface (read-only, stable under writes). */
async function scanSurface(
  surface: (typeof CREDENTIAL_SURFACES)[number],
  batchSize: number
): Promise<CredentialRow[]> {
  const m = model(db, surface.model);
  const rows: CredentialRow[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await m.findMany({
      select: { id: true, [surface.field]: true },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    rows.push(...page);
    if (page.length < batchSize) break;
    cursor = page[page.length - 1].id;
  }
  return rows;
}

function truncateReason(reason: string): string {
  // Crypto/parse error messages contain no plaintext, but keep reasons
  // short and structural anyway.
  return reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
}

// ─── Credential re-encryption migration ─────────────────────────────

/**
 * Batched, idempotent re-encryption of every stored credential row to
 * `targetKeyVersion`. See the SAFETY CONTRACT at the top of this file.
 *
 * Per batch (inside ONE transaction via withAtomicAudit):
 *   • rows are decrypted with their CURRENT key material (any version,
 *     including the legacy fallback path),
 *   • re-encrypted under the target version,
 *   • round-trip verified (decrypt(newCiphertext) === plaintext),
 *   • written back, and the mandatory audit event commits WITH them.
 * Any failure rolls the whole batch back — those rows stay on their old
 * key and remain decryptable (mixed-version reads are transparent).
 */
export async function migrateCredentialsToKeyVersion(params: {
  actorId: string;
  /** Key version to migrate TO. Defaults to the active encrypt version. */
  targetKeyVersion?: string;
  /** Rows per transaction. Default 100. */
  batchSize?: number;
  /** Surface names to migrate (default: all). */
  surfaces?: CredentialSurfaceName[];
  /** Progress reporting — counts, versions and fingerprints ONLY. */
  onProgress?: (progress: ReEncryptionProgress) => void;
  requestId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<RotationReport> {
  const targetKeyVersion = params.targetKeyVersion ?? getCurrentKeyVersion();
  if (!isKeyVersionConfigured(targetKeyVersion)) {
    throw new Error(
      `migrateCredentialsToKeyVersion: target key version '${targetKeyVersion}' is not configured`
    );
  }
  const batchSize = Math.max(1, params.batchSize ?? 100);
  const surfaces = CREDENTIAL_SURFACES.filter(
    (s) => !params.surfaces || params.surfaces.includes(s.name as CredentialSurfaceName)
  );
  const keyFingerprints: Record<string, string> = {
    [targetKeyVersion]: keyVersionFingerprint(targetKeyVersion),
  };
  if (targetKeyVersion !== LEGACY_KEY_VERSION) {
    keyFingerprints[LEGACY_KEY_VERSION] = keyVersionFingerprint(LEGACY_KEY_VERSION);
  }

  const reports: SurfaceMigrationReport[] = [];
  const auditLogIds: string[] = [];
  let anyFailed = false;

  for (const surface of surfaces) {
    const report: SurfaceMigrationReport = {
      surface: surface.name,
      scanned: 0,
      migrated: 0,
      skipped: 0,
      failed: 0,
      failures: [],
      fromKeyVersions: {},
    };
    let rows: CredentialRow[];
    try {
      rows = await scanSurface(surface, batchSize);
    } catch (error) {
      anyFailed = true;
      report.failures.push({
        rowId: '(surface)',
        reason: truncateReason(error instanceof Error ? error.message : String(error)),
      });
      reports.push(report);
      continue;
    }
    report.scanned = rows.length;

    for (let batchIndex = 0; batchIndex * batchSize < rows.length; batchIndex++) {
      const batch = rows.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);
      const updates: { rowId: string; fromVersion: string; newValue: string }[] = [];

      for (const row of batch) {
        const value = row[surface.field];
        if (!value) {
          report.skipped += 1; // nullable surface / no credential stored
          continue;
        }
        const version = getCiphertextKeyVersion(value);
        if (version === null) {
          // Corrupt/unparseable envelope: NEVER overwrite — left untouched.
          report.failed += 1;
          report.failures.push({ rowId: row.id, reason: 'unparseable ciphertext envelope — row left untouched' });
          continue;
        }
        report.fromKeyVersions[version] = (report.fromKeyVersions[version] ?? 0) + 1;
        if (version === targetKeyVersion) {
          report.skipped += 1; // already migrated (idempotent re-run)
          continue;
        }
        try {
          const plaintext = decryptCredential(value); // legacy fallback read path handles any version
          const reEncrypted = encryptCredentialWithKeyVersion(plaintext, targetKeyVersion);
          if (decryptCredential(reEncrypted) !== plaintext) {
            throw new Error('re-encryption round-trip verification failed');
          }
          updates.push({ rowId: row.id, fromVersion: version, newValue: reEncrypted });
        } catch (error) {
          // Row stays on its old key — still decryptable. Recorded, not thrown.
          report.failed += 1;
          report.failures.push({
            rowId: row.id,
            reason: truncateReason(error instanceof Error ? error.message : String(error)),
          });
        }
      }

      if (updates.length > 0) {
        try {
          // Per-batch transaction: row updates + MANDATORY audit event
          // commit together or roll back together (withAtomicAudit).
          const { auditLogId } = await withAtomicAudit(
            async (tx) => {
              const txModel = model(tx, surface.model);
              for (const update of updates) {
                await txModel.update({
                  where: { id: update.rowId },
                  data: { [surface.field]: update.newValue },
                });
              }
              return updates.map((u) => u.rowId);
            },
            (migratedIds) => ({
              actorId: params.actorId,
              action: 'encryption_key_migration_batch',
              resource: surface.name,
              details: {
                migrated: migratedIds.length,
                fromKeyVersions: updates.reduce<Record<string, number>>((acc, u) => {
                  acc[u.fromVersion] = (acc[u.fromVersion] ?? 0) + 1;
                  return acc;
                }, {}),
                targetKeyVersion,
                targetKeyFingerprint: keyFingerprints[targetKeyVersion],
                batchIndex,
                rowIds: migratedIds,
              },
              severity: 'HIGH',
              metadata: { keyRotation: true, surface: surface.name, batchIndex },
              requestId: params.requestId ?? null,
              ipAddress: params.ipAddress ?? null,
              userAgent: params.userAgent ?? null,
            })
          );
          auditLogIds.push(auditLogId);
          report.migrated += updates.length;
        } catch (error) {
          // Whole batch rolled back — rows remain on the old key and
          // stay decryptable. Recovery: re-run (idempotent).
          anyFailed = true;
          for (const update of updates) {
            report.failed += 1;
            report.failures.push({
              rowId: update.rowId,
              reason: `batch transaction rolled back (${truncateReason(
                error instanceof Error ? error.message : String(error)
              )}) — row left on key version '${update.fromVersion}'`,
            });
          }
        }
      }

      params.onProgress?.({
        surface: surface.name,
        phase: 'migrating',
        batchIndex,
        scanned: report.scanned,
        migrated: report.migrated,
        skipped: report.skipped,
        failed: report.failed,
      });
    }

    if (report.failed > 0) anyFailed = true;
    reports.push(report);
  }

  // Post-migration verification pass (read-only).
  const verification = await verifyCredentialKeyMigration({ targetKeyVersion, surfaces: surfaces.map((s) => s.name as CredentialSurfaceName) });
  const legacyKeyStillRequired =
    verification.staleCount > 0 ||
    verification.undecryptableCount > 0 ||
    targetKeyVersion !== LEGACY_KEY_VERSION; // conservative: legacy key stays until retired manually

  const nextSteps: string[] = [];
  nextSteps.push(
    legacyKeyStillRequired
      ? `KEEP the legacy key configured: USER_AI_PROVIDER_ENCRYPTION_KEY (key version '${LEGACY_KEY_VERSION}') must remain resolvable while stale=${verification.staleCount}, undecryptable=${verification.undecryptableCount}.`
      : `All stored ciphertexts are on key version '${targetKeyVersion}' and verified decryptable. Legacy key may be retired from configuration by an explicit operator action (keep a recoverable copy).`
  );
  if (targetKeyVersion !== LEGACY_KEY_VERSION) {
    nextSteps.push(
      `Persist the '${targetKeyVersion}' key in USER_AI_PROVIDER_ENCRYPTION_KEYS and set USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION=${targetKeyVersion} so other processes encrypt with it.`
    );
  }
  if (anyFailed || !verification.complete) {
    nextSteps.push('Re-run migrateCredentialsToKeyVersion() — it is idempotent and only processes rows not yet on the target version.');
  }

  // Completion audit event (own transaction, atomic-audit helper).
  try {
    const auditLogId = await db.$transaction(async (tx) =>
      appendAuditEventInTx(tx, {
        actorId: params.actorId,
        action: 'encryption_key_migration_completed',
        resource: 'encryption_key_rotation',
        details: {
          ok: !anyFailed && verification.complete,
          targetKeyVersion,
          targetKeyFingerprint: keyFingerprints[targetKeyVersion],
          legacyKeyFingerprint: keyFingerprints[LEGACY_KEY_VERSION] ?? null,
          surfaces: reports.map((r) => ({
            surface: r.surface,
            scanned: r.scanned,
            migrated: r.migrated,
            skipped: r.skipped,
            failed: r.failed,
          })),
          verification: {
            complete: verification.complete,
            staleCount: verification.staleCount,
            undecryptableCount: verification.undecryptableCount,
          },
          legacyKeyStillRequired,
        },
        severity: 'HIGH',
        outcome: anyFailed || !verification.complete ? 'failed' : 'success',
        metadata: { keyRotation: true },
        requestId: params.requestId ?? null,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
      })
    );
    auditLogIds.push(auditLogId);
  } catch {
    // Audit-only failure at completion boundary: the migration data is
    // already committed per batch (each batch carried its own atomic
    // audit event). Surface the gap via the report; never roll back
    // verified data.
    anyFailed = true;
    nextSteps.push('Completion audit event could not be written — check AuditLog health and re-run for a fresh audit trail.');
  }

  return {
    ok: !anyFailed && verification.complete,
    targetKeyVersion,
    surfaces: reports,
    verification,
    legacyKeyStillRequired,
    keyFingerprints,
    auditLogIds,
    nextSteps,
  };
}

// ─── Verification (gate for retiring legacy key material) ────────────

/**
 * Read-only verification that every stored credential ciphertext
 * decrypts under currently-configured key material AND is on the target
 * key version. `complete === true` is the ONLY condition under which
 * retiring old key material may even be CONSIDERED (still an explicit,
 * recoverable operator action — code never removes key material).
 */
export async function verifyCredentialKeyMigration(params: {
  targetKeyVersion: string;
  surfaces?: CredentialSurfaceName[];
}): Promise<MigrationVerification> {
  const surfaces = CREDENTIAL_SURFACES.filter(
    (s) => !params.surfaces || params.surfaces.includes(s.name as CredentialSurfaceName)
  );
  const bySurface: MigrationVerification['bySurface'] = {};
  let scanned = 0;
  let onTargetVersion = 0;
  let staleCount = 0;
  let undecryptableCount = 0;

  for (const surface of surfaces) {
    const stats = { scanned: 0, onTargetVersion: 0, stale: 0, undecryptable: 0 };
    const rows = await scanSurface(surface, 500);
    for (const row of rows) {
      const value = row[surface.field];
      if (!value) continue;
      stats.scanned += 1;
      const version = getCiphertextKeyVersion(value);
      if (version === null || !canDecrypt(value)) {
        stats.undecryptable += 1;
        undecryptableCount += 1;
        continue;
      }
      if (version === params.targetKeyVersion) {
        stats.onTargetVersion += 1;
        onTargetVersion += 1;
      } else {
        stats.stale += 1;
        staleCount += 1;
      }
    }
    bySurface[surface.name] = stats;
    scanned += stats.scanned;
  }

  return {
    complete: staleCount === 0 && undecryptableCount === 0,
    scanned,
    onTargetVersion,
    staleCount,
    undecryptableCount,
    bySurface,
  };
}

// ─── One-call safe rotation ─────────────────────────────────────────

/**
 * Safe rotation of the credential encryption key:
 *   1. register the NEW key version (runtime; operator persists it in
 *      USER_AI_PROVIDER_ENCRYPTION_KEYS — key material is an INPUT
 *      here; no code path generates, logs or returns key material),
 *   2. re-encrypt every stored credential row to it (batched, verified,
 *      per-batch transactional, audited),
 *   3. verify the migration end-to-end,
 *   4. only when fully verified, switch the ACTIVE encrypt version,
 *   5. audit the rotation completion with masked fingerprints.
 *
 * The OLD key material is never deleted or disabled: legacy ciphertexts
 * keep decrypting through the fallback read path, and the report's
 * `legacyKeyStillRequired` + nextSteps tell the operator when it is safe
 * to retire the legacy key from configuration (manual, recoverable).
 */
export async function rotateCredentialEncryptionKey(params: {
  actorId: string;
  /** REQUIRED 64-char hex (32-byte) key for the new version. Generate with generateMasterKey() or a secret manager. */
  newKeyHex: string;
  /** Version id for the new key (default "k2"). Cannot be the legacy version. */
  targetKeyVersion?: string;
  batchSize?: number;
  surfaces?: CredentialSurfaceName[];
  /** Switch the active encrypt version after full verification (default true). */
  switchActiveVersion?: boolean;
  onProgress?: (progress: ReEncryptionProgress) => void;
  requestId?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}): Promise<RotationReport> {
  const targetKeyVersion = params.targetKeyVersion ?? 'k2';
  if (targetKeyVersion === LEGACY_KEY_VERSION) {
    throw new Error(`rotateCredentialEncryptionKey: target version cannot be the legacy '${LEGACY_KEY_VERSION}'`);
  }
  // Validates format and rejects legacy-version override; throws before
  // any data is touched when the key material is malformed.
  registerKeyVersion(targetKeyVersion, params.newKeyHex);

  const previousActive = getCurrentKeyVersion();
  const report = await migrateCredentialsToKeyVersion({
    actorId: params.actorId,
    targetKeyVersion,
    batchSize: params.batchSize,
    surfaces: params.surfaces,
    onProgress: params.onProgress,
    requestId: params.requestId,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
  });

  if (report.ok && params.switchActiveVersion !== false) {
    // Only after verification complete: new writes use the new key.
    // Reads of old ciphertexts keep working (fallback path preserved).
    setActiveKeyVersion(targetKeyVersion);
  }

  // Rotation completion audit event (own transaction).
  try {
    const auditLogId = await db.$transaction(async (tx) =>
      appendAuditEventInTx(tx, {
        actorId: params.actorId,
        action: 'encryption_key_rotation_completed',
        resource: 'encryption_key_rotation',
        details: {
          fromActiveKeyVersion: previousActive,
          toActiveKeyVersion: report.ok && params.switchActiveVersion !== false ? targetKeyVersion : previousActive,
          targetKeyVersion,
          targetKeyFingerprint: report.keyFingerprints[targetKeyVersion],
          ok: report.ok,
          verification: {
            complete: report.verification.complete,
            staleCount: report.verification.staleCount,
            undecryptableCount: report.verification.undecryptableCount,
          },
          legacyKeyStillRequired: report.legacyKeyStillRequired,
          migratedTotal: report.surfaces.reduce((sum, s) => sum + s.migrated, 0),
        },
        severity: 'CRITICAL',
        outcome: report.ok ? 'success' : 'failed',
        metadata: { keyRotation: true },
        requestId: params.requestId ?? null,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
      })
    );
    report.auditLogIds.push(auditLogId);
  } catch {
    // Never roll back verified migration data because the completion
    // audit row could not be written; the per-batch audit events are
    // already committed atomically with each batch.
    report.nextSteps.push('Rotation completion audit event could not be written — check AuditLog health.');
  }

  return report;
}
