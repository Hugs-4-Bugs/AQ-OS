// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/social/connections/oauth/[platform]/callback
// (W4-A, social publishing OAuth boundary)
//
// The provider redirect lands here after user consent:
//   ?code=...&state=<signed state from the authorize route>
// The state signature + TTL are verified (CSRF), the pending
// connection is resolved from the state, and markConnected performs
// the real code→token exchange (see social-account-service). Live
// operation requires the provider app approval — an EXTERNAL
// DEPENDENCY recorded in provider-config.ts; until then this
// callback returns the honest blocker.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { markConnected } from '@/lib/social/social-account-service';
import { resolveProviderConfig } from '@/lib/social/publishing/provider-config';
import {
  OAUTH_STATE_TTL_MS,
  verifyState,
} from '@/app/api/social/connections/[connectionId]/authorize/route';

type RouteContext = { params: Promise<{ platform: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { platform } = await context.params;
    const { searchParams } = new URL(request.url);
    const code = searchParams.get('code');
    const state = searchParams.get('state');
    const providerError = searchParams.get('error');

    if (providerError) {
      return NextResponse.json(
        {
          error: `The provider refused the authorization: ${providerError}${
            searchParams.get('error_description') ? ` (${searchParams.get('error_description')})` : ''
          }`,
          code: 'provider_refused',
        },
        { status: 400 }
      );
    }
    if (!code || !state) {
      return NextResponse.json(
        { error: 'Both `code` and `state` are required on the OAuth callback.' },
        { status: 400 }
      );
    }
    const availability = resolveProviderConfig(platform);
    if (!availability.configured || !availability.config) {
      return NextResponse.json(
        { error: availability.blocker, code: 'external_dependency' },
        { status: 503 }
      );
    }

    // Resolve the pending connection for this platform in tenant scope.
    const connection = await db.socialAccountConnection.findFirst({
      where: { userId: user.id, orgId: user.orgId, platform, status: 'pending_authorization' },
    });
    if (!connection) {
      return NextResponse.json(
        {
          error: `No pending_authorization ${platform} connection found in this scope — create one first.`,
          code: 'not_found',
        },
        { status: 404 }
      );
    }

    // CSRF + TTL verification of the signed state.
    const stateCheck = verifyState(state, {
      connectionId: connection.id,
      userId: user.id,
      platform,
    });
    if (!stateCheck.ok) {
      return NextResponse.json({ error: stateCheck.error, code: 'invalid_state' }, { status: 400 });
    }

    const result = await markConnected({
      user: { id: user.id, orgId: user.orgId },
      connectionId: connection.id,
      authorizationEvidence: {
        provider: platform,
        grantedAt: new Date().toISOString(),
        scopes: availability.config.scopes,
        authorizationCode: code,
      },
    });
    if (!result.ok) {
      const status =
        result.code === 'not_found' ? 404 : result.code === 'forbidden' ? 403 : 400;
      return NextResponse.json({ error: result.error, code: result.code }, { status });
    }
    return NextResponse.json({
      connected: true,
      platform,
      stateTtlMinutes: OAUTH_STATE_TTL_MS / 60_000,
    });
  });
}
