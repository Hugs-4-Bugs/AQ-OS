// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH /api/social/connections/[connectionId]
// (NEW-03, issue #230)
//
// GET: one tenant-scoped connection record.
// PATCH action-based transitions:
//   { action: 'mark_connected', authorizationEvidence } — the governed
//     gate (W4-A): with a real OAuth authorizationCode + a configured
//     provider app it exchanges the code for tokens, binds the provider
//     identity and encrypts the token (AES-256-GCM). Without either,
//     it refuses honestly with the precise blocker — never a fake
//     connection.
//   { action: 'revoke', reason? }   — connected/pending → revoked
//     (provider-side token revoke + local clear)
//   { action: 'expire' }             — connected/pending → expired
//   { action: 'check_health' }        — honest health: a REAL provider
//     identity check when configured (never a faked success); the
//     precise blocker is reported when it is not.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  checkConnectionHealth,
  expireConnection,
  getConnection,
  markConnected,
  revokeConnection,
  type AuthorizationEvidence,
} from '@/lib/social/social-account-service';

type RouteContext = { params: Promise<{ connectionId: string }> };

const ACTIONS = ['mark_connected', 'revoke', 'expire', 'check_health'] as const;

const httpStatusFor = (code: string): number => {
  switch (code) {
    case 'not_found':
      return 404;
    case 'forbidden':
      return 403;
    case 'conflict':
      return 409;
    case 'rate_limited':
      return 429;
    default:
      return 400;
  }
};

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { connectionId } = await context.params;
    const result = await getConnection({
      user: { id: user.id, orgId: user.orgId },
      connectionId,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result);
  });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { connectionId } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    const action = typeof body.action === 'string' ? body.action : '';
    if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) {
      return NextResponse.json(
        { error: `action must be one of: ${ACTIONS.join(', ')}.` },
        { status: 400 }
      );
    }

    const sessionUser = { id: user.id, orgId: user.orgId };
    let result;
    if (action === 'mark_connected') {
      const evidence = body.authorizationEvidence as Partial<AuthorizationEvidence>;
      result = await markConnected({
        user: sessionUser,
        connectionId,
        authorizationEvidence: evidence as AuthorizationEvidence,
      });
    } else if (action === 'revoke') {
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        return NextResponse.json({ error: 'reason must be a string.' }, { status: 400 });
      }
      result = await revokeConnection({
        user: sessionUser,
        connectionId,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      });
    } else if (action === 'expire') {
      result = await expireConnection({ user: sessionUser, connectionId });
    } else {
      result = await checkConnectionHealth({ user: sessionUser, connectionId });
    }

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result);
  });
}
