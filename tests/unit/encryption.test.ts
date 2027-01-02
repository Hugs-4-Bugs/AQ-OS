import crypto from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const originalEncryptionKey = process.env.ENCRYPTION_KEY;
const originalNodeEnv = process.env['NODE_ENV'];

afterEach(() => {
  if (originalEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = originalEncryptionKey;
  if (originalNodeEnv === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
  else Reflect.set(process.env, 'NODE_ENV', originalNodeEnv);
  vi.resetModules();
  vi.restoreAllMocks();
});

async function loadEncryption(nodeEnv: string, encryptionKey?: string) {
  Reflect.set(process.env, 'NODE_ENV', nodeEnv);
  if (encryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = encryptionKey;
  vi.resetModules();
  return import('@/lib/encryption');
}

function legacyCiphertext(key: Buffer, plaintext: string): string {
  const iv = Buffer.from('000102030405060708090a0b', 'hex');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

describe('AES-256-GCM encryption key handling', () => {
  it('uses a valid 32-byte development fallback and round-trips data', async () => {
    const encryption = await loadEncryption('development');
    const encrypted = encryption.encrypt('development fallback payload');
    expect(encryption.isEncrypted(encrypted)).toBe(true);
    expect(encryption.decrypt(encrypted)).toBe('development fallback payload');
  });

  it('preserves legacy 64-character hexadecimal key derivation and ciphertext format', async () => {
    const keyHex = '0123456789abcdef'.repeat(4);
    const key = Buffer.from(keyHex, 'hex');
    const encryption = await loadEncryption('test', keyHex);
    const fixture = legacyCiphertext(key, 'legacy hex ciphertext');
    expect(encryption.decrypt(fixture)).toBe('legacy hex ciphertext');
    expect(encryption.isEncrypted(encryption.encrypt('new payload'))).toBe(true);
  });

  it('preserves legacy 32-character UTF-8 key derivation', async () => {
    const keyText = '0123456789abcdef0123456789abcdef';
    const encryption = await loadEncryption('test', keyText);
    expect(encryption.decrypt(legacyCiphertext(Buffer.from(keyText, 'utf8'), 'legacy utf8 ciphertext')))
      .toBe('legacy utf8 ciphertext');
  });

  it('preserves SHA-256 derivation for other and multibyte key strings', async () => {
    const keyText = 'legacy-密钥-material-with-extra-length';
    const derivedKey = crypto.createHash('sha256').update(keyText).digest();
    const encryption = await loadEncryption('test', keyText);
    expect(encryption.decrypt(legacyCiphertext(derivedKey, 'legacy hashed ciphertext')))
      .toBe('legacy hashed ciphertext');
  });

  it('fails closed in production when ENCRYPTION_KEY is missing', async () => {
    const encryption = await loadEncryption('production');
    expect(() => encryption.assertEncryptionKeyConfigured()).toThrow(/ENCRYPTION_KEY must be configured/);
    expect(() => encryption.encrypt('must not use a fallback')).toThrow('Encryption failed');
  });

  it('allows production startup when a non-empty compatible key is configured', async () => {
    const encryption = await loadEncryption('production', '0123456789abcdef0123456789abcdef');
    expect(() => encryption.assertEncryptionKeyConfigured()).not.toThrow();
    expect(encryption.decrypt(encryption.encrypt('production payload'))).toBe('production payload');
  });

  it('rejects whitespace-only production configuration', async () => {
    const encryption = await loadEncryption('production', '   ');
    expect(() => encryption.assertEncryptionKeyConfigured()).toThrow(/ENCRYPTION_KEY must be configured/);
  });

  it('accepts plaintext values for the existing migration path', async () => {
    const encryption = await loadEncryption('test', '0123456789abcdef0123456789abcdef');
    expect(encryption.decrypt('legacy-plaintext-token')).toBe('legacy-plaintext-token');
  });

  it('returns an empty string for tampered ciphertext instead of plaintext', async () => {
    const encryption = await loadEncryption('test', '0123456789abcdef0123456789abcdef');
    const encrypted = encryption.encrypt('sensitive token');
    const [iv, tag, ciphertext] = encrypted.split(':');
    const finalByte = ciphertext.slice(-2);
    const tampered = `${iv}:${tag}:${ciphertext.slice(0, -2)}${finalByte === '00' ? '01' : '00'}`;
    expect(encryption.decrypt(tampered)).toBe('');
  });

  it('does not reuse a cached key after the module is reloaded with a new key', async () => {
    const firstKey = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const secondKey = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const first = await loadEncryption('test', firstKey);
    const fixture = legacyCiphertext(Buffer.from(secondKey, 'utf8'), 'second key payload');
    expect(first.decrypt(fixture)).toBe('');
    const second = await loadEncryption('test', secondKey);
    expect(second.decrypt(fixture)).toBe('second key payload');
  });
});
