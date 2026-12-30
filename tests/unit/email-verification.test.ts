// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Email Verification Service (NEW-02)
// Covers: syntax validation, MX classification (present / no-MX /
// DNS-outage / timeout), provider adapter classification + safe
// provider failure, caching + freshness + stale reverification,
// honest `unknown` when no provider is configured, persistence
// upsert and persistence-failure tolerance.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('dns', () => {
  const resolveMx = vi.fn();
  const promises = { resolveMx };
  return { default: { promises }, promises, __esModule: true };
});

vi.mock('@/lib/db', () => ({
  db: {
    emailVerification: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
  },
}));

import { promises as dns } from 'dns';
import {
  verifyEmailAddress,
  isValidEmailSyntax,
  resolveVerificationProvider,
  normalizeEmail,
  type EmailVerificationProviderAdapter,
} from '@/lib/email/verification-service';
import { db } from '@/lib/db';

const mockDb = db as any;
const mockResolveMx = dns.resolveMx as ReturnType<typeof vi.fn>;

const realAdapter = (
  result: { status: 'valid' | 'invalid' | 'risky' | 'catch_all' | 'unknown'; confidence?: number }
): EmailVerificationProviderAdapter => ({
  id: 'test-provider',
  verify: vi.fn(async () => ({
    status: result.status,
    confidence: result.confidence ?? null,
    detail: JSON.stringify({ test: true }),
  })),
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.emailVerification.findUnique.mockResolvedValue(null);
  mockDb.emailVerification.upsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({
    ...create,
    checkedAt: create.checkedAt as Date,
  }));
  mockResolveMx.mockResolvedValue([{ exchange: 'mx.example.com', priority: 10 }]);
});

describe('isValidEmailSyntax', () => {
  it.each([
    'user@example.com',
    'first.last+tag@sub.example.co.uk',
    "o'brien@example.com",
  ])('accepts %s', (email) => {
    expect(isValidEmailSyntax(email)).toBe(true);
  });

  it.each([
    'plainaddress',
    '@example.com',
    'user@',
    'user@@example.com',
    'user @example.com',
    'user@example',
    '.dot.start@example.com',
    'user..double@example.com',
    '',
  ])('rejects %s', (email) => {
    expect(isValidEmailSyntax(email)).toBe(false);
  });

  it('normalizes case and whitespace', () => {
    expect(normalizeEmail('  User@Example.COM ')).toBe('user@example.com');
  });
});

describe('verifyEmailAddress — syntax gate', () => {
  it('returns invalid for malformed addresses without DNS or provider work', async () => {
    const result = await verifyEmailAddress({ email: 'not-an-email' });
    expect(result.status).toBe('invalid');
    expect(result.source).toBe('syntax');
    expect(result.expiresAt).toBeNull(); // syntax facts do not go stale
    expect(mockResolveMx).not.toHaveBeenCalled();
    expect(mockDb.emailVerification.upsert).not.toHaveBeenCalled();
  });
});

describe('verifyEmailAddress — MX classification', () => {
  it('ENOTFOUND (domain has no MX) → invalid no_mx, persisted', async () => {
    mockResolveMx.mockRejectedValue(Object.assign(new Error('queryMx ENOTFOUND example.com'), { code: 'ENOTFOUND' }));
    const result = await verifyEmailAddress({ email: 'user@nonexistent-domain-xyz.example' });
    expect(result.status).toBe('invalid');
    expect(result.source).toBe('mx');
    expect(result.detail).toContain('no_mx');
    expect(mockDb.emailVerification.upsert).toHaveBeenCalledOnce();
  });

  it('network DNS failure → honest unknown dns_unavailable with short freshness', async () => {
    mockResolveMx.mockRejectedValue(Object.assign(new Error('queryTxt ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    const result = await verifyEmailAddress({ email: 'user@example.com' });
    expect(result.status).toBe('unknown');
    expect(result.detail).toContain('dns_unavailable');
    expect(result.expiresAt).not.toBeNull();
    expect(result.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it('MX timeout → bounded, honest unknown (never stalls, never invalid)', async () => {
    vi.useFakeTimers();
    try {
      mockResolveMx.mockImplementation(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('never')), 60_000))
      );
      const pending = verifyEmailAddress({ email: 'user@example.com', freshnessHours: 1 });
      // Advance past the 5s internal MX bound.
      const settled = await Promise.race([
        pending.then((r) => r),
        vi.advanceTimersByTimeAsync(6_000).then(() => pending),
      ]);
      expect(settled.status).toBe('unknown');
      expect(settled.detail).toContain('dns_unavailable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('MX present + no provider adapter → honest unknown, never claims valid', async () => {
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter: null });
    expect(result.status).toBe('unknown');
    expect(result.provider).toBe('none');
    expect(result.source).toBe('mx');
    expect(result.detail).toContain('no verification provider configured');
    expect(mockDb.emailVerification.upsert).toHaveBeenCalledOnce();
  });
});

describe('verifyEmailAddress — provider adapter', () => {
  it('provider verdict + confidence are persisted with the provider id', async () => {
    const result = await verifyEmailAddress({
      email: 'user@example.com',
      adapter: realAdapter({ status: 'valid', confidence: 0.97 }),
    });
    expect(result.status).toBe('valid');
    expect(result.provider).toBe('test-provider');
    expect(result.source).toBe('provider');
    expect(result.confidence).toBe(0.97);
    const upsertArgs = mockDb.emailVerification.upsert.mock.calls[0][0];
    expect(upsertArgs.where).toEqual({ email: 'user@example.com' });
    expect(upsertArgs.create.status).toBe('valid');
  });

  it('adapter failure degrades to unknown with source provider_error — never crashes, never valid', async () => {
    const adapter: EmailVerificationProviderAdapter = {
      id: 'failing-provider',
      verify: vi.fn(async () => {
        throw new Error('boom');
      }),
    };
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter });
    expect(result.status).toBe('unknown');
    expect(result.source).toBe('provider_error');
    expect(result.provider).toBe('failing-provider');
    expect(mockDb.emailVerification.upsert).toHaveBeenCalledOnce();
  });

  it('resolveVerificationProvider returns null when unconfigured or uncredentialed', () => {
    const prevProvider = process.env.EMAIL_VERIFICATION_PROVIDER;
    const prevKey = process.env.MILLIONVERIFIER_API_KEY;
    try {
      delete process.env.EMAIL_VERIFICATION_PROVIDER;
      expect(resolveVerificationProvider()).toBeNull();
      process.env.EMAIL_VERIFICATION_PROVIDER = 'millionverifier';
      delete process.env.MILLIONVERIFIER_API_KEY;
      expect(resolveVerificationProvider()).toBeNull(); // no credentials → local-only, fail-safe
      process.env.EMAIL_VERIFICATION_PROVIDER = 'unknown-provider';
      expect(resolveVerificationProvider()).toBeNull();
    } finally {
      if (prevProvider === undefined) delete process.env.EMAIL_VERIFICATION_PROVIDER;
      else process.env.EMAIL_VERIFICATION_PROVIDER = prevProvider;
      if (prevKey === undefined) delete process.env.MILLIONVERIFIER_API_KEY;
      else process.env.MILLIONVERIFIER_API_KEY = prevKey;
    }
  });
});

describe('verifyEmailAddress — cache + freshness', () => {
  it('fresh provider verdict is served from cache without provider/MX work', async () => {
    mockDb.emailVerification.findUnique.mockResolvedValue({
      email: 'user@example.com',
      status: 'valid',
      provider: 'millionverifier',
      source: 'provider',
      confidence: 0.95,
      detail: null,
      checkedAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const adapter = realAdapter({ status: 'invalid' });
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter });
    expect(result.cached).toBe(true);
    expect(result.status).toBe('valid');
    expect(result.source).toBe('cache');
    expect(adapter.verify).not.toHaveBeenCalled();
    expect(mockResolveMx).not.toHaveBeenCalled();
  });

  it('expired verdict is re-verified (stale reverification)', async () => {
    mockDb.emailVerification.findUnique.mockResolvedValue({
      email: 'user@example.com',
      status: 'valid',
      provider: 'millionverifier',
      source: 'provider',
      confidence: 0.95,
      detail: null,
      checkedAt: new Date(Date.now() - 100 * 60 * 60 * 1000),
      expiresAt: new Date(Date.now() - 60_000), // stale
    });
    const adapter = realAdapter({ status: 'risky' });
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter });
    expect(result.cached).toBe(false);
    expect(result.status).toBe('risky');
    expect(adapter.verify).toHaveBeenCalledOnce();
  });

  it('force bypasses the cache', async () => {
    mockDb.emailVerification.findUnique.mockResolvedValue({
      email: 'user@example.com',
      status: 'valid',
      provider: 'millionverifier',
      source: 'provider',
      confidence: 0.95,
      detail: null,
      checkedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const adapter = realAdapter({ status: 'risky' });
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter, force: true });
    expect(result.cached).toBe(false);
    expect(adapter.verify).toHaveBeenCalledOnce();
  });

  it('local-only (provider none) rows are not served from cache', async () => {
    mockDb.emailVerification.findUnique.mockResolvedValue({
      email: 'user@example.com',
      status: 'valid',
      provider: 'none',
      source: 'mx',
      confidence: null,
      detail: null,
      checkedAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter: null });
    expect(result.cached).toBe(false); // re-computed locally
    expect(result.status).toBe('unknown'); // and honestly downgraded
  });
});

describe('verifyEmailAddress — persistence resilience', () => {
  it('persistence failure does not crash the caller', async () => {
    mockDb.emailVerification.upsert.mockRejectedValue(new Error('db down'));
    const result = await verifyEmailAddress({ email: 'user@example.com', adapter: null });
    expect(result.status).toBe('unknown');
    expect(result.source).toBe('mx');
  });
});
