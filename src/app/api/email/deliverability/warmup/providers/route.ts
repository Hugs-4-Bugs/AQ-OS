// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/email/deliverability/warmup/providers
// (NEW-02, issue #226)
//
// GET: the provider registry — every EVALUATED CANDIDATE class with
// its honest authorizationState (all 'not_authorized' today) and its
// activationRequirements, plus the ACTIVATION_BLOCKER verbatim.
// POST: an authorization ATTEMPT { providerKey } — the activation
// gate. It ALWAYS refuses honestly (HTTP 400, code 'validation',
// error = ACTIVATION_BLOCKER, activationRequirements) and records
// the 'rejected' provider status with the blocker as the reason.
//
// No provider is authorized: no contract exists, no credentials
// exist, and no warmup email is sent.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { authorizeProvider } from '@/lib/email/warmup/warmup-lifecycle-service';
import { ACTIVATION_BLOCKER, listWarmupProviders } from '@/lib/email/warmup/warmup-provider-registry';

const httpStatusFor = (code: string): number => {
  switch (code) {
    case 'not_found':
      return 404;
    case 'forbidden':
      return 403;
    case 'conflict':
      return 409;
    default:
      return 400;
  }
};

export async function GET(request: NextRequest) {
  return withAuth(request, async () => {
    return NextResponse.json({
      activationBlocker: ACTIVATION_BLOCKER,
      providers: listWarmupProviders().map((provider) => ({
        key: provider.key,
        displayName: provider.displayName,
        description: provider.description,
        capabilities: provider.capabilities,
        authorizationState: provider.authorizationState(),
        activationRequirements: provider.activationRequirements,
      })),
      note: 'Evaluated candidate classes only — no vendor has been engaged, no credentials exist, and no warmup exchange is operational.',
    });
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
    if (typeof body.providerKey !== 'string' || !body.providerKey) {
      return NextResponse.json(
        { error: 'providerKey is required.' },
        { status: 400 }
      );
    }
    // The activation gate — always refuses today, honestly.
    const result = await authorizeProvider({
      user: { id: user.id, orgId: user.orgId },
      providerKey: body.providerKey,
    });
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.activationRequirements
            ? { activationRequirements: result.activationRequirements }
            : {}),
        },
        { status: httpStatusFor(result.code) }
      );
    }
    // authorizeProvider never returns ok:true — kept for honesty of
    // the control flow; unreachable by construction.
    return NextResponse.json(result);
  });
}
