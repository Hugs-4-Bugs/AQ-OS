import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  verifyApiKey: vi.fn(),
  recordApiKeyUsage: vi.fn(),
  withRateLimit: vi.fn(),
  findUser: vi.fn(),
  hasFeatureAccess: vi.fn(),
  getAuthUser: vi.fn(),
}));

vi.mock('@/lib/api-key-service', () => ({
  verifyApiKey: mocks.verifyApiKey,
  recordApiKeyUsage: mocks.recordApiKeyUsage,
}));

vi.mock('@/lib/security/rate-limiter', () => ({
  withRateLimit: mocks.withRateLimit,
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: mocks.findUser },
  },
}));

vi.mock('@/lib/auth', () => ({
  getAuthUser: mocks.getAuthUser,
}));

vi.mock('@/lib/entitlement-service', () => ({
  hasFeatureAccess: mocks.hasFeatureAccess,
}));

const validVerification = {
  valid: true,
  apiKey: {
    id: 'key-1',
    userId: 'user-1',
    orgId: null,
    environment: 'live',
    scopes: ['leads.read'],
    status: 'active',
    rateLimitPerHour: 500,
  },
};

function request(): NextRequest {
  return new NextRequest('http://localhost:3000/api/leads', {
    method: 'GET',
    headers: { authorization: 'Bearer aq_live_test-key' },
  });
}

function user(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    email: 'owner@example.test',
    name: 'Owner',
    role: 'owner',
    plan: 'pro',
    orgId: null,
    emailVerified: true,
    avatar: null,
    isActive: true,
    deletedAt: null,
    mfaConfig: { isEnabled: false },
    subscriptions: [{ plan: 'pro', status: 'active' }],
    ...overrides,
  };
}

describe('API-key account lifecycle enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyApiKey.mockResolvedValue(validVerification);
    mocks.recordApiKeyUsage.mockResolvedValue(undefined);
    mocks.withRateLimit.mockReturnValue(null);
    mocks.hasFeatureAccess.mockReturnValue(true);
  });

  it('rejects a deactivated account even when its API key is otherwise valid', async () => {
    mocks.findUser.mockResolvedValue(user({ isActive: false }));

    const { withApiKeyAuth } = await import('@/lib/api-key-middleware');
    const result = await withApiKeyAuth(request());

    expect(result.authenticated).toBe(false);
    if (!result.authenticated) expect(result.error.status).toBe(401);
    expect(mocks.recordApiKeyUsage).not.toHaveBeenCalled();
  });

  it('rejects a soft-deleted account even when its API key is otherwise valid', async () => {
    mocks.findUser.mockResolvedValue(user({ deletedAt: new Date('2026-01-01T00:00:00.000Z') }));

    const { withApiKeyAuth } = await import('@/lib/api-key-middleware');
    const result = await withApiKeyAuth(request());

    expect(result.authenticated).toBe(false);
    if (!result.authenticated) expect(result.error.status).toBe(401);
    expect(mocks.recordApiKeyUsage).not.toHaveBeenCalled();
  });

  it('continues to authenticate an active account and records key usage', async () => {
    mocks.findUser.mockResolvedValue(user());

    const { withApiKeyAuth } = await import('@/lib/api-key-middleware');
    const result = await withApiKeyAuth(request());

    expect(result.authenticated).toBe(true);
    expect(mocks.recordApiKeyUsage).toHaveBeenCalledOnce();
  });
});
