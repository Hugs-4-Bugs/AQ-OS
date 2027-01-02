// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/POST /api/email/deliverability/warmup (NEW-02, #226)
//
// GET: the honest warmup overview — mailboxes with per-mailbox honest
// status notes, the ACTIVATION_BLOCKER verbatim, the provider registry
// (each candidate's authorizationState + activationRequirements) and
// the disclosed default ramp schedule.
// POST: create a mailbox lifecycle record (status 'not_configured').
//
// Warmup lifecycle records only — NO warmup email is sent by this
// product while no provider is authorized (no authorized contract
// exists; see docs/product/email/WARMUP-PROVIDER-EVALUATION.md).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { createMailbox, getWarmupOverview } from '@/lib/email/warmup/warmup-lifecycle-service';

/** Result code → HTTP status (house convention). */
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
  return withAuth(request, async (user) => {
    const result = await getWarmupOverview({ id: user.id, orgId: user.orgId });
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
    if (typeof body.emailAddress !== 'string' || !body.emailAddress) {
      return NextResponse.json(
        { error: 'emailAddress is required.' },
        { status: 400 }
      );
    }
    const result = await createMailbox({
      user: { id: user.id, orgId: user.orgId },
      emailAddress: body.emailAddress,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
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
