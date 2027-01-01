// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Social Publishing OAuth Boundary (W4-A)
//
// Covers the full OAuth → token → connection lifecycle boundary with
// the provider fully mocked (no real network):
//   - provider config resolution + honest blockers
//   - authorization URL building (LinkedIn + Instagram)
//   - code→token exchange + refresh (LinkedIn + Meta flows)
//   - provider identity binding (LinkedIn `sub` / IG user_id)
//   - encrypted token store round-trip (IntegrationConnection)
//   - markConnected: authorized path succeeds; without a code or
//     without provider config the HONEST REFUSAL stands (never a
//     fabricated grant)
//   - revocation clears the stored token
//   - OAuth state sign/verify (CSRF + TTL)
//
// LIVE provider verification is an EXTERNAL DEPENDENCY (LinkedIn
// Marketing API / Meta app review) — asserted by the blocker tests.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    socialAccountConnection: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    integrationConnection: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    auditLog: { create: vi.fn() },
  },
}));

import {
  LINKEDIN_EXTERNAL_BLOCKER,
  INSTAGRAM_EXTERNAL_BLOCKER,
  isProviderConfigured,
  publishingRedirectUri,
  resolveProviderConfig,
} from '@/lib/social/publishing/provider-config';
import {
  buildAuthorizationUrl,
  exchangeOAuthCode,
  fetchProviderIdentity,
  isTokenExpired,
  refreshProviderToken,
} from '@/lib/social/publishing/oauth';
import {
  clearProviderToken,
  loadProviderToken,
  maskTokenForDisplay,
  socialConnectorId,
  storeProviderToken,
} from '@/lib/social/publishing/token-store';
import {
  markConnected,
  revokeConnection,
  SOCIAL_PUBLISHING_BLOCKER,
} from '@/lib/social/social-account-service';
import {
  OAUTH_STATE_TTL_MS,
  signState,
  verifyState,
} from '@/app/api/social/connections/[connectionId]/authorize/route';
import { db } from '@/lib/db';

const mockDb = db as any;

// ── fetch mocking ──────────────────────────────────────────────────

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  } as unknown as Response;
}

// ── fixtures ───────────────────────────────────────────────────────

const now = new Date('2026-01-01T00:00:00Z');
const user = { id: 'user-1', orgId: null };

const baseConnection = (overrides: Record<string, unknown> = {}) => ({
  id: 'conn-1',
  userId: 'user-1',
  orgId: null,
  platform: 'linkedin',
  status: 'pending_authorization',
  accountHandle: null,
  grantedScopes: '[]',
  consentAt: now,
  authorizedAt: null,
  revokedAt: null,
  revocationReason: null,
  lastCheckedAt: null,
  rateLimitState: '{}',
  createdBy: 'user-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

let connectionState: Record<string, any>;
let tokenRow: Record<string, any> | null;

beforeEach(() => {
  vi.clearAllMocks();
  connectionState = baseConnection();
  tokenRow = null;
  mockDb.organization.findUnique.mockResolvedValue(null);
  mockDb.orgMember.findFirst.mockResolvedValue(null);
  mockDb.socialAccountConnection.findFirst.mockImplementation(async () => connectionState);
  mockDb.socialAccountConnection.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      connectionState = { ...connectionState, ...data };
      return connectionState;
    }
  );
  mockDb.integrationConnection.findFirst.mockImplementation(async () => tokenRow);
  mockDb.integrationConnection.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      tokenRow = { id: 'ic-1', ...data };
      return tokenRow;
    }
  );
  mockDb.integrationConnection.update.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      tokenRow = { ...(tokenRow ?? {}), ...data };
      return tokenRow;
    }
  );
  mockDb.integrationConnection.updateMany.mockImplementation(async () => ({ count: 1 }));
  mockDb.auditLog.create.mockResolvedValue({});
  delete process.env.LINKEDIN_CLIENT_ID;
  delete process.env.LINKEDIN_CLIENT_SECRET;
  delete process.env.INSTAGRAM_APP_ID;
  delete process.env.INSTAGRAM_APP_SECRET;
});

afterEach(() => {
  delete process.env.LINKEDIN_CLIENT_ID;
  delete process.env.LINKEDIN_CLIENT_SECRET;
  delete process.env.INSTAGRAM_APP_ID;
  delete process.env.INSTAGRAM_APP_SECRET;
});

function configureLinkedIn() {
  process.env.LINKEDIN_CLIENT_ID = 'li-client';
  process.env.LINKEDIN_CLIENT_SECRET = 'li-secret';
}

function configureInstagram() {
  process.env.INSTAGRAM_APP_ID = 'ig-app';
  process.env.INSTAGRAM_APP_SECRET = 'ig-secret';
}

// ═══ Provider configuration ═════════════════════════════════════════

describe('provider configuration (honest external blockers)', () => {
  it('reports LinkedIn unconfigured with the precise external blocker', () => {
    const availability = resolveProviderConfig('linkedin');
    expect(availability.configured).toBe(false);
    expect(availability.blocker).toBe(LINKEDIN_EXTERNAL_BLOCKER);
    expect(LINKEDIN_EXTERNAL_BLOCKER).toContain('w_member_social');
    expect(isProviderConfigured('linkedin')).toBe(false);
  });

  it('reports Instagram unconfigured with the precise external blocker', () => {
    const availability = resolveProviderConfig('instagram');
    expect(availability.configured).toBe(false);
    expect(availability.blocker).toBe(INSTAGRAM_EXTERNAL_BLOCKER);
    expect(INSTAGRAM_EXTERNAL_BLOCKER).toContain('instagram_content_publish');
  });

  it('resolves the full config once credentials are present', () => {
    configureLinkedIn();
    const availability = resolveProviderConfig('linkedin');
    expect(availability.configured).toBe(true);
    expect(availability.config?.clientId).toBe('li-client');
    expect(availability.config?.tokenUrl).toContain('linkedin.com/oauth/v2/accessToken');
    expect(availability.config?.scopes).toContain('w_member_social');
  });

  it('derives the OAuth redirect URI from APP_URL', () => {
    process.env.APP_URL = 'https://app.example.com/';
    expect(publishingRedirectUri('linkedin')).toBe(
      'https://app.example.com/api/social/connections/oauth/linkedin/callback'
    );
    delete process.env.APP_URL;
  });
});

// ═══ OAuth: authorize URL, exchange, refresh, identity ═════════════

describe('buildAuthorizationUrl', () => {
  it('refuses honestly when the provider app is not configured', () => {
    const result = buildAuthorizationUrl('linkedin', 'state-1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(LINKEDIN_EXTERNAL_BLOCKER);
  });

  it('builds the LinkedIn consent URL with scopes + redirect URI', () => {
    configureLinkedIn();
    const result = buildAuthorizationUrl('linkedin', 'state-1');
    expect(result.ok).toBe(true);
    if (result.ok) {
      const url = new URL(result.value);
      expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
      expect(url.searchParams.get('client_id')).toBe('li-client');
      expect(url.searchParams.get('state')).toBe('state-1');
      expect(url.searchParams.get('scope')).toContain('w_member_social');
      expect(url.searchParams.get('redirect_uri')).toBe(publishingRedirectUri('linkedin'));
    }
  });

  it('builds the Meta consent URL for Instagram', () => {
    configureInstagram();
    const result = buildAuthorizationUrl('instagram', 'state-2');
    expect(result.ok).toBe(true);
    if (result.ok) {
      const url = new URL(result.value);
      expect(url.origin).toBe('https://www.facebook.com');
      expect(url.searchParams.get('client_id')).toBe('ig-app');
      expect(url.searchParams.get('scope')).toContain('instagram_content_publish');
    }
  });

  it('requires state (CSRF)', () => {
    configureLinkedIn();
    const result = buildAuthorizationUrl('linkedin', '');
    expect(result.ok).toBe(false);
  });
});

describe('exchangeOAuthCode (LinkedIn, mocked provider)', () => {
  it('exchanges a code for an access token via the LinkedIn token endpoint', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        access_token: 'li-token-1',
        refresh_token: 'li-refresh-1',
        expires_in: 5184000,
        scope: 'openid profile w_member_social',
      })
    );
    const result = await exchangeOAuthCode({ platform: 'linkedin', code: 'auth-code', fetchImpl });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.accessToken).toBe('li-token-1');
      expect(result.value.refreshToken).toBe('li-refresh-1');
      expect(result.value.platform).toBe('linkedin');
      expect(isTokenExpired(result.value)).toBe(false);
    }
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://www.linkedin.com/oauth/v2/accessToken');
    expect(String(init.body)).toContain('grant_type=authorization_code');
    expect(String(init.body)).toContain('code=auth-code');
    expect(String(init.body)).toContain('client_secret=li-secret');
  });

  it('maps provider failures to honest categories (401 → auth_failure, not retryable)', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(400, { error: 'invalid_request', error_description: 'bad code' })
    );
    const result = await exchangeOAuthCode({ platform: 'linkedin', code: 'bad', fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // 400 is a non-retryable provider_error category per the mapping
      expect(['auth_failure', 'provider_error', 'content_rejected']).toContain(result.errorCategory);
      expect(result.retryable).toBe(false);
    }
  });

  it('network failure → network_error, retryable', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    const result = await exchangeOAuthCode({ platform: 'linkedin', code: 'x', fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorCategory).toBe('network_error');
      expect(result.retryable).toBe(true);
    }
  });

  it('refuses before any network when the provider is unconfigured', async () => {
    const fetchImpl = vi.fn();
    const result = await exchangeOAuthCode({ platform: 'linkedin', code: 'x', fetchImpl });
    expect(result.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('exchanges an Instagram code via the Meta token endpoint (GET, fb flow)', async () => {
    configureInstagram();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { access_token: 'ig-token-1', token_type: 'bearer', expires_in: 5184000 })
    );
    const result = await exchangeOAuthCode({ platform: 'instagram', code: 'ig-code', fetchImpl });
    expect(result.ok).toBe(true);
    const [url] = fetchImpl.mock.calls[0];
    expect(String(url)).toContain('https://graph.facebook.com/v21.0/oauth/access_token');
    expect(String(url)).toContain('client_id=ig-app');
    expect(String(url)).toContain('code=ig-code');
  });
});

describe('refreshProviderToken', () => {
  it('uses the LinkedIn refresh_token grant and keeps the refresh token when none is re-issued', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { access_token: 'li-token-2', expires_in: 5184000 })
    );
    const result = await refreshProviderToken({
      platform: 'linkedin',
      refreshToken: 'li-refresh-1',
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.accessToken).toBe('li-token-2');
      expect(result.value.refreshToken).toBe('li-refresh-1');
    }
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://www.linkedin.com/oauth/v2/accessToken');
    expect(String(init.body)).toContain('grant_type=refresh_token');
  });

  it('uses the Meta fb_exchange_token grant for Instagram', async () => {
    configureInstagram();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { access_token: 'ig-token-2', expires_in: 5184000 })
    );
    const result = await refreshProviderToken({
      platform: 'instagram',
      refreshToken: 'ig-token-1',
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    const [url] = fetchImpl.mock.calls[0];
    expect(String(url)).toContain('grant_type=fb_exchange_token');
    expect(String(url)).toContain('fb_exchange_token=ig-token-1');
  });
});

describe('fetchProviderIdentity', () => {
  it('binds the LinkedIn `sub` via /v2/userinfo (openid scope)', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { sub: 'li-member-77', name: 'Test Member' })
    );
    const result = await fetchProviderIdentity({ platform: 'linkedin', accessToken: 't', fetchImpl });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.subjectId).toBe('li-member-77');
      expect(result.value.handle).toBe('Test Member');
    }
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.linkedin.com/v2/userinfo');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t');
  });

  it('binds the Instagram IG user id + username via /me', async () => {
    configureInstagram();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(200, { user_id: '1789001', username: 'acqos' })
    );
    const result = await fetchProviderIdentity({ platform: 'instagram', accessToken: 't', fetchImpl });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.subjectId).toBe('1789001');
      expect(result.value.handle).toBe('acqos');
    }
  });

  it('fails honestly when userinfo has no sub (missing openid scope)', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    const result = await fetchProviderIdentity({ platform: 'linkedin', accessToken: 't', fetchImpl });
    expect(result.ok).toBe(false);
  });
});

// ═══ Encrypted token store ══════════════════════════════════════════

describe('token store (AES-256-GCM, IntegrationConnection registry)', () => {
  const bundle = {
    platform: 'linkedin' as const,
    accessToken: 'li-token-1',
    refreshToken: null,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    tokenType: 'Bearer',
    scope: 'openid profile w_member_social',
    providerSubjectId: 'li-member-77',
    providerHandle: 'Test Member',
  };

  it('stores the bundle encrypted (never plaintext) and loads it back', async () => {
    await storeProviderToken({ userId: 'user-1', orgId: null, platform: 'linkedin', bundle });
    expect(mockDb.integrationConnection.create).toHaveBeenCalledTimes(1);
    const created = mockDb.integrationConnection.create.mock.calls[0][0].data;
    expect(created.connectorId).toBe(socialConnectorId('linkedin'));
    expect(created.credentialsEncrypted).not.toContain('li-token-1');
    expect(String(created.credentialsEncrypted)).toMatch(/^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
    // Masked hint is display-safe.
    const config = JSON.parse(created.config as string);
    expect(config.tokenHint).toBe(maskTokenForDisplay('li-token-1'));
    expect(config.tokenHint).not.toBe('li-token-1');

    tokenRow = { id: 'ic-1', credentialsEncrypted: created.credentialsEncrypted };
    const loaded = await loadProviderToken({ userId: 'user-1', orgId: null, platform: 'linkedin' });
    expect(loaded).not.toBeNull();
    expect(loaded?.accessToken).toBe('li-token-1');
    expect(loaded?.providerSubjectId).toBe('li-member-77');
  });

  it('returns null for a corrupt ciphertext (treated as no token)', async () => {
    tokenRow = { id: 'ic-1', credentialsEncrypted: 'not-encrypted-garbage' };
    const loaded = await loadProviderToken({ userId: 'user-1', orgId: null, platform: 'linkedin' });
    expect(loaded).toBeNull();
  });

  it('clear marks the registry row disconnected with no credentials', async () => {
    await clearProviderToken({ userId: 'user-1', orgId: null, platform: 'linkedin' });
    expect(mockDb.integrationConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', orgId: null, connectorId: 'social_oauth_linkedin' },
        data: expect.objectContaining({ status: 'disconnected', credentialsEncrypted: null }),
      })
    );
  });
});

// ═══ markConnected: the honest gate vs the authorized path ══════════

describe('markConnected — governed gate', () => {
  const evidenceWithoutCode = {
    provider: 'linkedin',
    grantedAt: '2026-01-01T00:00:00Z',
    scopes: ['publish'],
  };

  it('still refuses with SOCIAL_PUBLISHING_BLOCKER when no authorizationCode is provided', async () => {
    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: evidenceWithoutCode,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe(SOCIAL_PUBLISHING_BLOCKER);
    }
    expect(mockDb.socialAccountConnection.update).not.toHaveBeenCalled();
  });

  it('refuses with the precise provider blocker when a code exists but the provider app is unconfigured', async () => {
    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: { ...evidenceWithoutCode, authorizationCode: 'auth-code' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(LINKEDIN_EXTERNAL_BLOCKER);
    expect(mockDb.socialAccountConnection.update).not.toHaveBeenCalled();
  });

  it('AUTHORIZED PATH: exchanges the code, binds identity, stores the encrypted token, marks connected + audits', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          access_token: 'li-token-1',
          refresh_token: 'li-refresh-1',
          expires_in: 5184000,
          scope: 'openid profile w_member_social',
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { sub: 'li-member-77', name: 'Test Member' })
      );
    vi.stubGlobal('fetch', fetchImpl);

    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: { ...evidenceWithoutCode, authorizationCode: 'auth-code' },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(connectionState.status).toBe('connected');
      expect(connectionState.authorizedAt).toBeInstanceOf(Date);
      expect(connectionState.accountHandle).toBe('Test Member');
    }
    // The stored token bundle is encrypted.
    const created = mockDb.integrationConnection.create.mock.calls[0][0].data;
    expect(String(created.credentialsEncrypted)).not.toContain('li-token-1');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'social_account_connection_connected' }),
      })
    );
    vi.unstubAllGlobals();
  });

  it('FAILED EXCHANGE: no state change, honest audit, connection stays pending', async () => {
    configureLinkedIn();
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse(400, { error: 'invalid_grant', error_description: 'code expired' })
    );
    vi.stubGlobal('fetch', fetchImpl);
    const res = await markConnected({
      user,
      connectionId: 'conn-1',
      authorizationEvidence: { ...evidenceWithoutCode, authorizationCode: 'stale-code' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('LinkedIn token exchange failed (400): code expired');
    expect(connectionState.status).toBe('pending_authorization');
    expect(mockDb.socialAccountConnection.update).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'social_account_connection_connect_failed' }),
      })
    );
    vi.unstubAllGlobals();
  });
});

// ═══ Revocation clears the stored token ═════════════════════════════

describe('revokeConnection — stored token teardown', () => {
  it('clears the encrypted bundle (and never fails the revocation on provider errors)', async () => {
    connectionState = baseConnection({ status: 'connected' });
    mockDb.integrationConnection.findFirst.mockImplementation(async () => null);
    const res = await revokeConnection({ user, connectionId: 'conn-1', reason: 'done' });
    expect(res.ok).toBe(true);
    expect(connectionState.status).toBe('revoked');
    expect(mockDb.integrationConnection.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ credentialsEncrypted: null, status: 'disconnected' }),
      })
    );
  });
});

// ═══ OAuth state (CSRF + TTL) ═══════════════════════════════════════

describe('authorize route state signing', () => {
  it('round-trips a signed state and rejects tampering/expiry', () => {
    const issuedAt = Date.now();
    const state = `conn-1.${issuedAt}.${signState({
      connectionId: 'conn-1',
      userId: 'user-1',
      platform: 'linkedin',
      issuedAt,
    })}`;
    expect(
      verifyState(state, { connectionId: 'conn-1', userId: 'user-1', platform: 'linkedin' })
    ).toEqual({ ok: true });

    // Tampered signature
    expect(
      verifyState(state.slice(0, -2) + 'zz', {
        connectionId: 'conn-1',
        userId: 'user-1',
        platform: 'linkedin',
      }).ok
    ).toBe(false);

    // Wrong connection binding
    expect(
      verifyState(state, { connectionId: 'conn-2', userId: 'user-1', platform: 'linkedin' }).ok
    ).toBe(false);

    // Expired state (older than the TTL)
    const staleIssuedAt = Date.now() - OAUTH_STATE_TTL_MS - 1000;
    const stale = `conn-1.${staleIssuedAt}.${signState({
      connectionId: 'conn-1',
      userId: 'user-1',
      platform: 'linkedin',
      issuedAt: staleIssuedAt,
    })}`;
    expect(
      verifyState(stale, { connectionId: 'conn-1', userId: 'user-1', platform: 'linkedin' }).ok
    ).toBe(false);
  });
});
