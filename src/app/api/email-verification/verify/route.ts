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
import {
  verifyEmailAddress,
  normalizeEmail,
  resolveVerificationAdapterForCaller,
} from '@/lib/email/verification-service';
import { assertProviderCallAllowed } from '@/lib/integrations/provider-credentials';

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      const body = (await request.json().catch(() => ({}))) as { email?: string; force?: boolean };
      const email = normalizeEmail(String(body.email ?? ''));
      if (!email) {
        return NextResponse.json({ error: 'email is required' }, { status: 400 });
      }

      // Phase 2 (#151): resolve the adapter through the central
      // credential plane, and honor the workspace budget guard. A blocked
      // provider call DEGRADES to local checks (syntax + MX) — no spend,
      // honest unknown, never fabricated provider verdicts.
      const adapter = await resolveVerificationAdapterForCaller(user.orgId);
      let adapterForCall = adapter;
      let budgetNotice: string | undefined;
      if (adapter) {
        const decision = await assertProviderCallAllowed({
          provider: 'millionverifier',
          orgId: user.orgId,
        });
        if (!decision.allowed) {
          adapterForCall = null;
          budgetNotice = decision.message;
        }
      }

      const result = await verifyEmailAddress({
        email,
        force: body.force === true,
        userId: user.id,
        orgId: user.orgId,
        adapter: adapterForCall,
      });
      return NextResponse.json({ result, budgetNotice });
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
