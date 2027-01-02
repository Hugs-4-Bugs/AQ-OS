// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Encryption Service (Phase 26 v3 + key lifecycle 5.6)
//
// AES-256-GCM encryption for user-level AI provider credentials and
// workspace/provider credential material.
//
// KEY LIFECYCLE (Mandate 5.6 — W2-C, additive & backward compatible)
// ------------------------------------------------------------------
// Envelope formats stored in credential columns:
//   v1 (legacy, UNVERSIONED key marker):
//       "v1:<iv_hex>:<tag_hex>:<ciphertext_hex>"
//       → always decrypted with the LEGACY key (key version "k1").
//   v2 (key-versioned):
//       "v2:<keyVersion>:<iv_hex>:<tag_hex>:<ciphertext_hex>"
//       → decrypted with the key registered for <keyVersion>.
//
// Key version registry (per key version id → 32-byte key):
//   • "k1"  — the LEGACY key. Source: USER_AI_PROVIDER_ENCRYPTION_KEY
//     (64-char hex) or the historical runtime fallback. Ciphertexts
//     WITHOUT a key-version marker are k1. NEVER remove this key while
//     any k1 ciphertext may exist — legacy fallback read path.
//   • "k2"+ — additional versions. Sources (merged, in order):
//       1. USER_AI_PROVIDER_ENCRYPTION_KEYS env — JSON object mapping
//          version id → 64-char hex key, e.g.
//          {"k2":"<64hex>","k3":"<64hex>"}
//       2. registerKeyVersion() runtime hook (used by the rotation
//          service in src/lib/security/key-rotation.ts). Runtime
//          registrations are for the current process only — the env
//          registry is the durable configuration.
//   Active (encrypt) version: USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION
//   env (default "k1") or setActiveKeyVersion() runtime override.
//
// ROTATION CONTRACT: rotation NEVER deletes or disables old key
// material. Old key versions remain resolvable so pre-rotation rows keep
// decrypting; only an explicit operator action (after the migration
// verifier reports zero stale rows) retires a key from configuration.
// ═══════════════════════════════════════════════════════════════════

import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const VERSION = 'v1';
// Envelope format v2 carries an explicit key-version marker.
const FORMAT_VERSION_V2 = 'v2';
// Key version id of the legacy (pre-rotation) key. Ciphertexts without
// a key-version marker are implicitly encrypted with this version.
export const LEGACY_KEY_VERSION = 'k1';
const KEY_VERSION_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/;
const KEY_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;

function getMasterKey(): Buffer {
  const envKey = process.env.USER_AI_PROVIDER_ENCRYPTION_KEY;
  if (envKey && /^[0-9a-fA-F]{64}$/.test(envKey)) {
    return Buffer.from(envKey, 'hex');
  }
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[Encryption] USER_AI_PROVIDER_ENCRYPTION_KEY not set or invalid (must be 64-char hex). Using runtime fallback.');
  }
  const fallback = process.env.AUTH_SECRET || process.env.JWT_SECRET || 'fallback-key-not-secure';
  return crypto.createHash('sha256').update(fallback).digest();
}

// ─── Key-version registry (additive lifecycle support) ────────────────

/** Runtime-registered key versions (process-local; env is durable). */
const runtimeKeyVersions = new Map<string, Buffer>();

/** Runtime override for the active (encrypt) version. */
let runtimeActiveKeyVersion: string | null = null;

function parseRegistryEnv(): Map<string, Buffer> {
  const parsed = new Map<string, Buffer>();
  const raw = process.env.USER_AI_PROVIDER_ENCRYPTION_KEYS;
  if (!raw) return parsed;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    for (const [version, value] of Object.entries(obj)) {
      if (typeof value === 'string' && KEY_VERSION_PATTERN.test(version) && KEY_HEX_PATTERN.test(value)) {
        parsed.set(version, Buffer.from(value, 'hex'));
      }
    }
  } catch {
    // Malformed registry config never breaks legacy reads: bad entries
    // are simply not resolvable, and resolution fails closed per version.
  }
  return parsed;
}

/**
 * Resolve the 32-byte key for a key version id.
 * "k1" always resolves to the legacy key material (never deleted).
 * Unknown versions throw (fail closed — never fall back to another key,
 * which would silently produce wrong plaintext or hide misconfig).
 */
function resolveKeyForVersion(keyVersion: string): Buffer {
  if (keyVersion === LEGACY_KEY_VERSION) {
    return getMasterKey();
  }
  const runtime = runtimeKeyVersions.get(keyVersion);
  if (runtime) return runtime;
  const fromEnv = parseRegistryEnv().get(keyVersion);
  if (fromEnv) return fromEnv;
  throw new Error(
    `Encryption key version '${keyVersion}' is not configured ` +
      `(set it in USER_AI_PROVIDER_ENCRYPTION_KEYS or registerKeyVersion())`
  );
}

/**
 * Register a key version at runtime (in-process). Used by the rotation
 * service before re-encryption so the new key is immediately usable
 * for reads/writes in this process. Durable configuration is still the
 * USER_AI_PROVIDER_ENCRYPTION_KEYS env var — operators must persist it.
 */
export function registerKeyVersion(keyVersion: string, hexKey: string): void {
  if (!KEY_VERSION_PATTERN.test(keyVersion)) {
    throw new Error('registerKeyVersion: version id must match [a-zA-Z0-9_-]{1,32}');
  }
  if (!KEY_HEX_PATTERN.test(hexKey)) {
    throw new Error('registerKeyVersion: key material must be 64-char hex (32 bytes)');
  }
  if (keyVersion === LEGACY_KEY_VERSION) {
    throw new Error(`registerKeyVersion: '${LEGACY_KEY_VERSION}' is reserved for the legacy key and cannot be overridden`);
  }
  runtimeKeyVersions.set(keyVersion, Buffer.from(hexKey, 'hex'));
}

/** True when a key version can currently be resolved (never exposes material). */
export function isKeyVersionConfigured(keyVersion: string): boolean {
  if (keyVersion === LEGACY_KEY_VERSION) return true;
  return runtimeKeyVersions.has(keyVersion) || parseRegistryEnv().has(keyVersion);
}

/**
 * Masked, non-reversing fingerprint of a key version (first 12 hex of
 * SHA-256 over the key bytes) — safe for logs/audit/progress. NEVER the
 * key material itself.
 */
export function keyVersionFingerprint(keyVersion: string): string {
  const key = resolveKeyForVersion(keyVersion);
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/** List resolvable key versions with masked fingerprints only. */
export function listConfiguredKeyVersions(): { version: string; fingerprint: string }[] {
  const versions = new Set<string>([LEGACY_KEY_VERSION, ...runtimeKeyVersions.keys(), ...parseRegistryEnv().keys()]);
  return [...versions].sort().map((version) => ({ version, fingerprint: keyVersionFingerprint(version) }));
}

/** The key version used for NEW encryption (default: legacy "k1"). */
export function getCurrentKeyVersion(): string {
  if (runtimeActiveKeyVersion) return runtimeActiveKeyVersion;
  const fromEnv = process.env.USER_AI_PROVIDER_ENCRYPTION_ACTIVE_VERSION;
  if (fromEnv && KEY_VERSION_PATTERN.test(fromEnv)) return fromEnv;
  return LEGACY_KEY_VERSION;
}

/**
 * Runtime override of the active (encrypt) version. Rotation switches
 * this ONLY after a fully verified migration. Does NOT affect reads of
 * existing ciphertexts (mixed-version reads always work) and NEVER
 * removes old key material.
 */
export function setActiveKeyVersion(keyVersion: string): void {
  if (!isKeyVersionConfigured(keyVersion)) {
    throw new Error(`setActiveKeyVersion: key version '${keyVersion}' is not configured`);
  }
  runtimeActiveKeyVersion = keyVersion;
}

/** Test/ops hook: clear the in-process active-version override. */
export function resetActiveKeyVersionOverride(): void {
  runtimeActiveKeyVersion = null;
}

/** Test/ops hook: forget runtime-registered key versions. */
export function clearRuntimeKeyVersions(): void {
  runtimeKeyVersions.clear();
}

// ─── Encrypt / decrypt (mixed-version aware) ─────────────────────────

export function encryptCredential(plaintext: string): string {
  return encryptCredentialWithKeyVersion(plaintext, getCurrentKeyVersion());
}

/**
 * Encrypt under an EXPLICIT key version. Version "k1" (legacy) produces
 * the historical "v1:iv:tag:ciphertext" envelope byte-for-byte, so the
 * default behavior is unchanged until an operator rotates keys.
 */
export function encryptCredentialWithKeyVersion(plaintext: string, keyVersion: string): string {
  if (!plaintext || typeof plaintext !== 'string') {
    throw new Error('encryptCredential: plaintext must be a non-empty string');
  }
  const key = resolveKeyForVersion(keyVersion);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  if (keyVersion === LEGACY_KEY_VERSION) {
    return `${VERSION}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
  }
  return `${FORMAT_VERSION_V2}:${keyVersion}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptCredential(encryptedPayload: string): string {
  if (!encryptedPayload || typeof encryptedPayload !== 'string') {
    throw new Error('decryptCredential: payload must be a non-empty string');
  }
  const parts = encryptedPayload.split(':');
  if (parts.length === 4 && parts[0] === VERSION) {
    // Legacy envelope — implicit key version k1 (legacy fallback read path).
    return decryptWithKey(LEGACY_KEY_VERSION, parts[1], parts[2], parts[3]);
  }
  if (parts.length === 5 && parts[0] === FORMAT_VERSION_V2) {
    // Key-versioned envelope — explicit marker.
    return decryptWithKey(parts[1], parts[2], parts[3], parts[4]);
  }
  throw new Error(
    `decryptCredential: unsupported payload format (expected ${VERSION}:iv:tag:ciphertext or ${FORMAT_VERSION_V2}:keyVersion:iv:tag:ciphertext)`
  );
}

function decryptWithKey(keyVersion: string, ivHex: string, tagHex: string, ciphertextHex: string): string {
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(ciphertextHex, 'hex');
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error('decryptCredential: malformed iv or auth tag');
  }
  const key = resolveKeyForVersion(keyVersion);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Key-version marker of a STORED ciphertext ("k1" for legacy envelopes).
 * Returns null when the payload is not a parseable envelope — callers
 * must treat such rows as corrupt and NEVER overwrite them silently.
 */
export function getCiphertextKeyVersion(encryptedPayload: string): string | null {
  if (!encryptedPayload || typeof encryptedPayload !== 'string') return null;
  const parts = encryptedPayload.split(':');
  if (parts.length === 4 && parts[0] === VERSION) return LEGACY_KEY_VERSION;
  if (parts.length === 5 && parts[0] === FORMAT_VERSION_V2 && KEY_VERSION_PATTERN.test(parts[1])) return parts[1];
  return null;
}

/**
 * Lazy-migration helper for future consumer opt-in (NOT called by any
 * consumer yet): returns a ciphertext re-encrypted under the ACTIVE key
 * version with decryptability verified, or null when the payload is
 * already on the active version or cannot be safely re-encrypted — the
 * caller then keeps the existing (still decryptable) ciphertext.
 */
export function reEncryptCredentialToActiveVersion(encryptedPayload: string): string | null {
  const current = getCiphertextKeyVersion(encryptedPayload);
  if (current === null) return null;
  if (current === getCurrentKeyVersion()) return null;
  try {
    const plaintext = decryptCredential(encryptedPayload);
    const reEncrypted = encryptCredential(plaintext);
    if (decryptCredential(reEncrypted) !== plaintext) return null; // verify before write-back
    return reEncrypted;
  } catch {
    return null;
  }
}

export function maskCredential(plaintext: string): string {
  if (!plaintext) return '(empty)';
  if (plaintext.length <= 8) return '*'.repeat(plaintext.length);
  return `${plaintext.slice(0, 4)}***${plaintext.slice(-4)}`;
}

export function canDecrypt(encryptedPayload: string): boolean {
  try {
    decryptCredential(encryptedPayload);
    return true;
  } catch {
    return false;
  }
}

export function generateMasterKey(): string {
  return crypto.randomBytes(32).toString('hex');
}
