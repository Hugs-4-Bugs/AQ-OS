// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST/GET /api/email-verification/verify (#223/#224)
//
// Verify a single email address through the server-side verification
// pipeline (syntax → MX → configured provider adapter). Tenant-safe:
// results are persisted globally by email (verification is a fact about
// an address, not tenant data) but usage is attributed to the caller.
// No secrets are returned; provider payloads are reduced to a summary.
// ═══════════════════════════════════════════════════════════════════

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { verifyEmailAddress, normalizeEmail } from '@/lib/email/verification-service';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = (await request.json().catch(() => ({}))) as { email?: string; force?: boolean };
      const email = normalizeEmail(String(body.email ?? ''));
      if (!email) {
        return NextResponse.json({ error: 'email is required' }, { status: 400 });
      }
      const result = await verifyEmailAddress({
        email,
        force: body.force === true,
        userId: user.id,
        orgId: user.orgId,
      });
      return NextResponse.json({ result });
    } catch (error) {
      console.error('[API /email-verification/verify] Error:', error);
      return NextResponse.json({ error: 'Verification failed' }, { status: 500 });
    }
  });
}

export async function GET(request: NextRequest) {
  return withAuth(request, async () => {
    try {
      const email = normalizeEmail(request.nextUrl.searchParams.get('email') ?? '');
      if (!email) {
        return NextResponse.json({ error: 'email query parameter is required' }, { status: 400 });
      }
      const result = await verifyEmailAddress({ email });
      return NextResponse.json({ result });
    } catch (error) {
      console.error('[API /email-verification/verify] Error:', error);
      return NextResponse.json({ error: 'Verification lookup failed' }, { status: 500 });
    }
  });
}
