// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Social Publishing Provider Configuration (W4-A)
//
// EXTERNAL DEPENDENCY (recorded honestly):
//   The governed publishing execution path (OAuth → token → publish)
//   is fully implemented behind this configuration boundary, but it
//   can only go LIVE when a provider app with the required approvals
//   exists:
//     - LinkedIn: a LinkedIn app with the `w_member_social` (member
//       share/publish) + `openid profile` scopes, reviewed per the
//       LinkedIn Marketing API Platform program.
//     - Instagram: a Meta app with `instagram_basic` +
//       `instagram_content_publish` scopes attached to an Instagram
//       Business/Creator account, per the Instagram Content Publishing
//       API approval.
//   Until LINKEDIN_CLIENT_ID/SECRET (or INSTAGRAM_APP_ID/SECRET) are
//   configured, every connection/publish attempt keeps refusing with
//   SOCIAL_PUBLISHING_BLOCKER — never a fake grant or fake delivery.
//
// Env (per platform):
//   LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET
//   INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET
//   Optional overrides: *_API_VERSION, APP_URL (redirect base).
// ═══════════════════════════════════════════════════════════════════

export const SOCIAL_PUBLISHING_PLATFORMS = ['linkedin', 'instagram'] as const;
export type SocialPublishingPlatform = (typeof SOCIAL_PUBLISHING_PLATFORMS)[number];

export interface ProviderConfig {
  platform: SocialPublishingPlatform;
  clientId: string;
  clientSecret: string;
  /** OAuth authorize endpoint the user is redirected to. */
  authorizeUrl: string;
  /** Token exchange/refresh endpoint (server-to-server). */
  tokenUrl: string;
  /** Scope string requested at authorize time. */
  scopes: string[];
  /** Base URL for platform API calls (health + publish). */
  apiBaseUrl: string;
  apiVersion: string;
}

export interface ProviderAvailability {
  configured: boolean;
  config: ProviderConfig | null;
  /** Human-readable external blocker when not configured. */
  blocker: string | null;
}

export const LINKEDIN_EXTERNAL_BLOCKER =
  'LinkedIn publishing requires a LinkedIn app with the `w_member_social` + `openid profile` scopes approved via the LinkedIn Marketing API Platform program. No such app approval is available to this product today — set LINKEDIN_CLIENT_ID/LINKEDIN_CLIENT_SECRET once obtained.';

export const INSTAGRAM_EXTERNAL_BLOCKER =
  'Instagram publishing requires a Meta app with `instagram_basic` + `instagram_content_publish` scopes attached to an Instagram Business/Creator account and approved by Meta. No such app approval is available to this product today — set INSTAGRAM_APP_ID/INSTAGRAM_APP_SECRET once obtained.';

/** Public API endpoints (no secrets) — safe to keep as constants. */
export const LINKEDIN_DEFAULTS = {
  authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
  tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
  apiBaseUrl: 'https://api.linkedin.com',
  apiVersion: '202501',
  scopes: ['openid', 'profile', 'w_member_social'],
} as const;

export const INSTAGRAM_DEFAULTS = {
  authorizeUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
  apiBaseUrl: 'https://graph.facebook.com/v21.0',
  apiVersion: 'v21.0',
  scopes: ['instagram_basic', 'instagram_content_publish', 'pages_show_list'],
} as const;

/**
 * Resolve the OAuth client configuration for a platform. Returns
 * { configured: false, blocker } when the provider app credentials
 * are absent — the honest gate every caller must respect.
 */
export function resolveProviderConfig(platform: string): ProviderAvailability {
  if (platform === 'linkedin') {
    const clientId = process.env.LINKEDIN_CLIENT_ID;
    const clientSecret = process.env.LINKEDIN_CLIENT_SECRET;
    if (clientId && clientSecret) {
      return {
        configured: true,
        config: {
          platform: 'linkedin',
          clientId,
          clientSecret,
          authorizeUrl: process.env.LINKEDIN_AUTHORIZE_URL || LINKEDIN_DEFAULTS.authorizeUrl,
          tokenUrl: process.env.LINKEDIN_TOKEN_URL || LINKEDIN_DEFAULTS.tokenUrl,
          scopes: (
            process.env.LINKEDIN_OAUTH_SCOPES || LINKEDIN_DEFAULTS.scopes.join(' ')
          ).split(/\s+/),
          apiBaseUrl: process.env.LINKEDIN_API_BASE_URL || LINKEDIN_DEFAULTS.apiBaseUrl,
          apiVersion: process.env.LINKEDIN_API_VERSION || LINKEDIN_DEFAULTS.apiVersion,
        },
        blocker: null,
      };
    }
    return { configured: false, config: null, blocker: LINKEDIN_EXTERNAL_BLOCKER };
  }
  if (platform === 'instagram') {
    const clientId = process.env.INSTAGRAM_APP_ID;
    const clientSecret = process.env.INSTAGRAM_APP_SECRET;
    if (clientId && clientSecret) {
      return {
        configured: true,
        config: {
          platform: 'instagram',
          clientId,
          clientSecret,
          authorizeUrl: process.env.INSTAGRAM_AUTHORIZE_URL || INSTAGRAM_DEFAULTS.authorizeUrl,
          tokenUrl: process.env.INSTAGRAM_TOKEN_URL || INSTAGRAM_DEFAULTS.tokenUrl,
          scopes: (
            process.env.INSTAGRAM_OAUTH_SCOPES || INSTAGRAM_DEFAULTS.scopes.join(',')
          ).split(','),
          apiBaseUrl: process.env.INSTAGRAM_API_BASE_URL || INSTAGRAM_DEFAULTS.apiBaseUrl,
          apiVersion: process.env.INSTAGRAM_API_VERSION || INSTAGRAM_DEFAULTS.apiVersion,
        },
        blocker: null,
      };
    }
    return { configured: false, config: null, blocker: INSTAGRAM_EXTERNAL_BLOCKER };
  }
  return {
    configured: false,
    config: null,
    blocker: `Unsupported publishing platform: ${platform}.`,
  };
}

/** Convenience predicate used by the governed gates. */
export function isProviderConfigured(platform: string): boolean {
  return resolveProviderConfig(platform).configured;
}

/**
 * The OAuth redirect URI registered with the provider app. Derived
 * from APP_URL / NEXT_PUBLIC_APP_URL so local, preview and prod all
 * work with a single registration each.
 */
export function publishingRedirectUri(platform: SocialPublishingPlatform): string {
  const base = (
    process.env.SOCIAL_OAUTH_REDIRECT_BASE ||
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  return `${base}/api/social/connections/oauth/${platform}/callback`;
}
