// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/email/deliverability/warmup/[mailboxId]/exchanges
// (NEW-02, issue #226)
//
// RECORD a reported warmup-exchange outcome against a mailbox:
//   { success: true|false }
//
// This endpoint only records state. It performs NO network operation
// and NO warmup email is sent by AcquisitionOS while no provider is
// authorized (see ACTIVATION_BLOCKER). Over-cap exchanges are refused
// honestly without being counted; while a mailbox is 'failed' the
// record works as a health probe (recovery stays gated behind
// the 'recover' transition).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { recordWarmupExchange } from '@/lib/email/warmup/warmup-lifecycle-service';

type RouteContext = { params: Promise<{ mailboxId: string }> };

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

export async function POST(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { mailboxId } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (typeof body.success !== 'boolean') {
      return NextResponse.json(
        { error: 'success (boolean) is required.' },
        { status: 400 }
      );
    }
    const result = await recordWarmupExchange({
      user: { id: user.id, orgId: user.orgId },
      mailboxId,
      success: body.success,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code, overCap: result.overCap ?? false },
        { status: httpStatusFor(result.code) }
      );
    }
    return NextResponse.json(result);
  });
}
