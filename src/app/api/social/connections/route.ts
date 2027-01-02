// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/social/connections (NEW-03, issue #230)
//
// GET: list the workspace's social account connections (members may
// view). POST: create a connection record (owner/admin). Connections
// start 'pending_authorization' and require explicit consent — they
// connect to nothing: no LinkedIn/Instagram API access exists for
// this product (see SOCIAL_PUBLISHING_BLOCKER in the service).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  createConnection,
  listConnections,
} from '@/lib/social/social-account-service';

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

export async function GET(request: NextRequest) {
  return withAuth(request, async (user) => {
    const { searchParams } = new URL(request.url);
    const result = await listConnections({
      user: { id: user.id, orgId: user.orgId },
      platform: searchParams.get('platform') ?? undefined,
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

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.platform !== 'string' || !body.platform) {
      return NextResponse.json({ error: 'platform is required.' }, { status: 400 });
    }
    if (typeof body.consent !== 'boolean') {
      return NextResponse.json(
        { error: 'consent (boolean) is required — it acknowledges the platform policy and product limits.' },
        { status: 400 }
      );
    }
    if (
      body.grantedScopes !== undefined &&
      !Array.isArray(body.grantedScopes)
    ) {
      return NextResponse.json(
        { error: 'grantedScopes must be an array of scope strings.' },
        { status: 400 }
      );
    }
    const result = await createConnection({
      user: { id: user.id, orgId: user.orgId },
      platform: body.platform,
      accountHandle: typeof body.accountHandle === 'string' ? body.accountHandle : undefined,
      grantedScopes: Array.isArray(body.grantedScopes)
        ? (body.grantedScopes as string[])
        : undefined,
      consent: body.consent,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result, { status: 201 });
  });
}
