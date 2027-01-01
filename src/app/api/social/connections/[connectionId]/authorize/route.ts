// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET /api/social/connections/[connectionId]/authorize
// (W4-A, social publishing OAuth boundary)
//
// Returns the provider OAuth consent URL for a pending_authorization
// connection. The state is a self-contained signed token
// (connectionId|userId|platform|issuedAt, HMAC-SHA256) valid for 10
// minutes — the callback verifies both signature and expiry, so the
// redirect is CSRF-safe without server-side nonce storage.
//
// When the provider app is not configured (today's default), the
// honest external blocker is returned with 503 — never a fake URL.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import * as crypto from 'crypto';
import { withAuth } from '@/lib/auth-middleware';
import { db } from '@/lib/db';
import { buildAuthorizationUrl } from '@/lib/social/publishing/oauth';

type RouteContext = { params: Promise<{ connectionId: string }> };

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function stateSigningSecret(): string {
  return process.env.AUTH_SECRET || process.env.JWT_SECRET || 'dev-only-state-secret';
}

export function signState(params: {
  connectionId: string;
  userId: string;
  platform: string;
  issuedAt: number;
}): string {
  return crypto
    .createHmac('sha256', stateSigningSecret())
    .update(`${params.connectionId}|${params.userId}|${params.platform}|${params.issuedAt}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyState(state: string, params: {
  connectionId: string;
  userId: string;
  platform: string;
}): { ok: true } | { ok: false; error: string } {
  const parts = state.split('.');
  if (parts.length !== 3) return { ok: false, error: 'Malformed OAuth state.' };
  const [connectionId, issuedAtRaw, signature] = parts;
  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt)) return { ok: false, error: 'Malformed OAuth state timestamp.' };
  const expected = signState({
    connectionId,
    userId: params.userId,
    platform: params.platform,
    issuedAt,
  });
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: 'OAuth state signature mismatch.' };
  }
  if (connectionId !== params.connectionId) {
    return { ok: false, error: 'OAuth state does not match this connection.' };
  }
  if (Date.now() - issuedAt > OAUTH_STATE_TTL_MS) {
    return { ok: false, error: 'OAuth state expired — restart the connection flow.' };
  }
  return { ok: true };
}

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { connectionId } = await context.params;
    const connection = await db.socialAccountConnection.findFirst({
      where: { id: connectionId, userId: user.id, orgId: user.orgId },
    });
    if (!connection) {
      return NextResponse.json(
        { error: 'Social account connection not found.', code: 'not_found' },
        { status: 404 }
      );
    }
    if (connection.status !== 'pending_authorization') {
      return NextResponse.json(
        {
          error: `Only a pending_authorization connection can start the OAuth flow (current: ${connection.status}).`,
          code: 'conflict',
        },
        { status: 409 }
      );
    }

    // Build the state FIRST, then the URL (the state is required by the
    // builder; a missing state is a programming error, not a blocker).
    const issuedAt = Date.now();
    const state = `${connection.id}.${issuedAt}.${signState({
      connectionId: connection.id,
      userId: user.id,
      platform: connection.platform,
      issuedAt,
    })}`;
    const url = buildAuthorizationUrl(connection.platform, state);
    if (!url.ok) {
      // Honest external blocker — the provider app is not configured.
      return NextResponse.json(
        { error: url.error, code: 'external_dependency' },
        { status: 503 }
      );
    }
    return NextResponse.json({ authorizationUrl: url.value, stateTtlMinutes: 10 });
  });
}
