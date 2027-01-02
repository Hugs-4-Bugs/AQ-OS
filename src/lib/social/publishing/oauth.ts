// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social OAuth (LinkedIn / Instagram) (W4-A)
//
// The full OAuth 2.0 boundary for governed social publishing:
//   - buildAuthorizationUrl: the consent redirect the user follows.
//   - exchangeOAuthCode: authorization_code → access token (+refresh).
//   - refreshProviderToken: refresh_token grant when the bundle is
//     expired or close to expiring.
//   - fetchProviderIdentity: resolves the platform account subject
//     (LinkedIn `sub` / Instagram IG-User id + username) so publishes
//     target the right author account.
//
// LIVE VERIFICATION is an EXTERNAL DEPENDENCY (see provider-config):
// the endpoints, request formats and response parsing are the real
// LinkedIn OAuth v2 / Meta Graph OAuth flows; they execute live only
// once provider app credentials + approval exist. Every function is
// fetch-injectable so tests drive it fully mocked (no real network).
// ═══════════════════════════════════════════════════════════════════

import {
  publishingRedirectUri,
  resolveProviderConfig,
  type ProviderConfig,
} from '@/lib/social/publishing/provider-config';

export type FetchLike = typeof fetch;

export interface ProviderTokenBundle {
  platform: 'linkedin' | 'instagram';
  accessToken: string;
  refreshToken: string | null;
  /** ISO timestamp after which accessToken is no longer valid. */
  expiresAt: string;
  tokenType: string;
  scope: string;
  /** Platform account subject (LinkedIn `sub`, Instagram IG user id). */
  providerSubjectId: string | null;
  providerHandle: string | null;
}

export type OAuthErrorCategory =
  | 'auth_failure'
  | 'rate_limit'
  | 'network_error'
  | 'provider_error'
  | 'unknown';

export type OAuthResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string; errorCategory: OAuthErrorCategory; retryable: boolean; status?: number };

function categoryForStatus(status: number): { errorCategory: OAuthErrorCategory; retryable: boolean } {
  if (status === 401 || status === 403) return { errorCategory: 'auth_failure', retryable: false };
  if (status === 429) return { errorCategory: 'rate_limit', retryable: true };
  if (status >= 500) return { errorCategory: 'provider_error', retryable: true };
  return { errorCategory: 'provider_error', retryable: false };
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// ── Authorization URL (consent redirect) ───────────────────────────

/**
 * Build the provider consent URL. Returns the provider blocker when
 * the app is not configured — the caller surfaces it honestly.
 */
export function buildAuthorizationUrl(platform: string, state: string): OAuthResult<string> {
  const availability = resolveProviderConfig(platform);
  if (!availability.configured || !availability.config) {
    return {
      ok: false,
      error: availability.blocker ?? 'Provider not configured.',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const config = availability.config;
  if (!state || typeof state !== 'string') {
    return {
      ok: false,
      error: 'state is required (CSRF protection for the OAuth redirect).',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: publishingRedirectUri(config.platform),
    state,
  });
  if (config.platform === 'linkedin') {
    params.set('scope', config.scopes.join(' '));
  } else {
    params.set('scope', config.scopes.join(','));
  }
  return { ok: true, value: `${config.authorizeUrl}?${params.toString()}` };
}

// ── Token exchange + refresh ───────────────────────────────────────

async function requestLinkedInToken(
  config: ProviderConfig,
  body: Record<string, string>,
  fetchImpl: FetchLike
): Promise<OAuthResult<ProviderTokenBundle>> {
  let response: Response;
  try {
    response = await fetchImpl(config.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body).toString(),
    });
  } catch (error) {
    return {
      ok: false,
      error: `LinkedIn token endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      errorCategory: 'network_error',
      retryable: true,
    };
  }
  const json = await readJson(response);
  if (!response.ok) {
    const { errorCategory, retryable } = categoryForStatus(response.status);
    return {
      ok: false,
      error: `LinkedIn token exchange failed (${response.status}): ${String(json.error_description ?? json.error ?? 'unknown error')}`,
      errorCategory,
      retryable,
      status: response.status,
    };
  }
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) {
    return {
      ok: false,
      error: 'LinkedIn token exchange returned no access_token.',
      errorCategory: 'provider_error',
      retryable: false,
      status: response.status,
    };
  }
  const expiresInSeconds = typeof json.expires_in === 'number' ? json.expires_in : 0;
  return {
    ok: true,
    value: {
      platform: 'linkedin',
      accessToken,
      refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : null,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      tokenType: typeof json.token_type === 'string' ? json.token_type : 'Bearer',
      scope: typeof json.scope === 'string' ? json.scope : config.scopes.join(' '),
      providerSubjectId: null,
      providerHandle: null,
    },
  };
}

async function requestInstagramToken(
  config: ProviderConfig,
  params: Record<string, string>,
  fetchImpl: FetchLike
): Promise<OAuthResult<ProviderTokenBundle>> {
  let response: Response;
  try {
    const url = `${config.tokenUrl}?${new URLSearchParams(params).toString()}`;
    response = await fetchImpl(url, { method: 'GET' });
  } catch (error) {
    return {
      ok: false,
      error: `Meta token endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      errorCategory: 'network_error',
      retryable: true,
    };
  }
  const json = await readJson(response);
  if (!response.ok) {
    const { errorCategory, retryable } = categoryForStatus(response.status);
    return {
      ok: false,
      error: `Meta token exchange failed (${response.status}): ${String(json.error_message ?? json.error ?? 'unknown error')}`,
      errorCategory,
      retryable,
      status: response.status,
    };
  }
  const accessToken = typeof json.access_token === 'string' ? json.access_token : '';
  if (!accessToken) {
    return {
      ok: false,
      error: 'Meta token exchange returned no access_token.',
      errorCategory: 'provider_error',
      retryable: false,
      status: response.status,
    };
  }
  const expiresInSeconds = typeof json.expires_in === 'number' ? json.expires_in : 0;
  return {
    ok: true,
    value: {
      platform: 'instagram',
      accessToken,
      refreshToken: null,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
      tokenType: typeof json.token_type === 'string' ? json.token_type : 'bearer',
      scope: config.scopes.join(','),
      providerSubjectId: null,
      providerHandle: null,
    },
  };
}

/**
 * Exchange an OAuth authorization code for a provider token bundle.
 * This is the step the provider redirects back to (see
 * publishingRedirectUri). Only runs when the provider app is
 * configured — otherwise the honest blocker is returned.
 */
export async function exchangeOAuthCode(params: {
  platform: string;
  code: string;
  redirectUri?: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthResult<ProviderTokenBundle>> {
  const availability = resolveProviderConfig(params.platform);
  if (!availability.configured || !availability.config) {
    return {
      ok: false,
      error: availability.blocker ?? 'Provider not configured.',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const config = availability.config;
  if (!params.code || typeof params.code !== 'string') {
    return {
      ok: false,
      error: 'code is required — the authorization redirect supplies it.',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  if (config.platform === 'linkedin') {
    return requestLinkedInToken(
      config,
      {
        grant_type: 'authorization_code',
        code: params.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: params.redirectUri ?? publishingRedirectUri('linkedin'),
      },
      fetchImpl
    );
  }
  return requestInstagramToken(
    config,
    {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: params.redirectUri ?? publishingRedirectUri('instagram'),
      code: params.code,
    },
    fetchImpl
  );
}

/**
 * Refresh a provider token bundle. LinkedIn uses the refresh_token
 * grant; Meta exchanges a short/long-lived token via
 * fb_exchange_token. Returns a fresh bundle (refresh preserves the
 * original refresh token for LinkedIn when a new one is not issued).
 */
export async function refreshProviderToken(params: {
  platform: string;
  refreshToken: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthResult<ProviderTokenBundle>> {
  const availability = resolveProviderConfig(params.platform);
  if (!availability.configured || !availability.config) {
    return {
      ok: false,
      error: availability.blocker ?? 'Provider not configured.',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const config = availability.config;
  if (!params.refreshToken || typeof params.refreshToken !== 'string') {
    return {
      ok: false,
      error: 'refreshToken is required.',
      errorCategory: 'auth_failure',
      retryable: false,
    };
  }
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  if (config.platform === 'linkedin') {
    const result = await requestLinkedInToken(
      config,
      {
        grant_type: 'refresh_token',
        refresh_token: params.refreshToken,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      },
      fetchImpl
    );
    if (result.ok && !result.value.refreshToken) {
      result.value.refreshToken = params.refreshToken;
    }
    return result;
  }
  return requestInstagramToken(
    config,
    {
      grant_type: 'fb_exchange_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      fb_exchange_token: params.refreshToken,
    },
    fetchImpl
  );
}

// ── Provider identity ──────────────────────────────────────────────

/**
 * Resolve the authorized platform account. LinkedIn: OpenID userinfo
 * (`sub`, plus `name` when the profile scope was granted). Instagram:
 * the IG User node (`user_id` + `username`). Called right after a
 * successful token exchange so the stored bundle is bound to the
 * account that will author the publishes.
 */
export async function fetchProviderIdentity(params: {
  platform: string;
  accessToken: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthResult<{ subjectId: string | null; handle: string | null }>> {
  const availability = resolveProviderConfig(params.platform);
  if (!availability.configured || !availability.config) {
    return {
      ok: false,
      error: availability.blocker ?? 'Provider not configured.',
      errorCategory: 'unknown',
      retryable: false,
    };
  }
  const config = availability.config;
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  const url =
    config.platform === 'linkedin'
      ? `${config.apiBaseUrl}/v2/userinfo`
      : `${config.apiBaseUrl}/me?fields=user_id,username`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${params.accessToken}` },
    });
  } catch (error) {
    return {
      ok: false,
      error: `Provider identity endpoint unreachable: ${error instanceof Error ? error.message : 'network error'}`,
      errorCategory: 'network_error',
      retryable: true,
    };
  }
  const json = await readJson(response);
  if (!response.ok) {
    const { errorCategory, retryable } = categoryForStatus(response.status);
    return {
      ok: false,
      error: `Provider identity lookup failed (${response.status}).`,
      errorCategory,
      retryable,
      status: response.status,
    };
  }
  if (config.platform === 'linkedin') {
    const sub = typeof json.sub === 'string' ? json.sub : null;
    if (!sub) {
      return {
        ok: false,
        error: 'LinkedIn userinfo returned no `sub` — the `openid` scope is required.',
        errorCategory: 'provider_error',
        retryable: false,
      };
    }
    return { ok: true, value: { subjectId: sub, handle: typeof json.name === 'string' ? json.name : null } };
  }
  const igUserId = typeof json.user_id === 'string' ? json.user_id : null;
  if (!igUserId) {
    return {
      ok: false,
      error: 'Instagram identity lookup returned no `user_id` — an Instagram Business account is required.',
      errorCategory: 'provider_error',
      retryable: false,
    };
  }
  return {
    ok: true,
    value: { subjectId: igUserId, handle: typeof json.username === 'string' ? json.username : null },
  };
}

/** True when the bundle is expired or expires within the skew window. */
export function isTokenExpired(bundle: { expiresAt: string }, skewMs = 60_000): boolean {
  const expiry = Date.parse(bundle.expiresAt);
  if (Number.isNaN(expiry)) return true;
  return expiry - Date.now() <= skewMs;
}

// ── Provider-side revocation (best-effort, disconnect path) ────────

/**
 * Revoke the token AT THE PROVIDER so the grant itself dies (not
 * just our copy). LinkedIn: POST oauth/v2/revoke with the app client
 * credentials + token. Meta/Instagram: DELETE /{userId}/permissions
 * with the user token. Both are best-effort — a network failure here
 * never blocks the local revocation (the stored token is cleared
 * regardless by the caller via clearProviderToken).
 */
export async function revokeProviderToken(params: {
  platform: string;
  bundle: { accessToken: string; providerSubjectId: string | null };
  fetchImpl?: FetchLike;
}): Promise<{ revoked: boolean; detail: string }> {
  const availability = resolveProviderConfig(params.platform);
  if (!availability.configured || !availability.config) {
    return { revoked: false, detail: availability.blocker ?? 'Provider not configured.' };
  }
  const config = availability.config;
  const fetchImpl = params.fetchImpl ?? (fetch as FetchLike);
  try {
    if (config.platform === 'linkedin') {
      const response = await fetchImpl(`${config.tokenUrl.replace(/accessToken$/, 'revoke')}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          token: params.bundle.accessToken,
        }).toString(),
      });
      if (response.ok) return { revoked: true, detail: 'Revoked at LinkedIn.' };
      return { revoked: false, detail: `LinkedIn revoke returned ${response.status}.` };
    }
    const subject = params.bundle.providerSubjectId ?? 'me';
    const response = await fetchImpl(`${config.apiBaseUrl}/${subject}/permissions`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${params.bundle.accessToken}` },
    });
    if (response.ok) return { revoked: true, detail: 'Revoked at Meta.' };
    return { revoked: false, detail: `Meta revoke returned ${response.status}.` };
  } catch (error) {
    return {
      revoked: false,
      detail: `Provider revoke unreachable: ${error instanceof Error ? error.message : 'network error'}`,
    };
  }
}
