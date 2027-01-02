// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — GET/PATCH /api/email/deliverability/warmup/[mailboxId]
// (NEW-02, issue #226)
//
// GET: one tenant-scoped warmup mailbox record + its honest status
// note + the ACTIVATION_BLOCKER (no warmup email is sent in any
// state while no provider is authorized).
// PATCH: update displayName / dailyVolumeCap (cap > 0 only during
// warming/active — validation otherwise).
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import { getWarmupMailbox, updateMailbox } from '@/lib/email/warmup/warmup-lifecycle-service';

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

export async function GET(request: NextRequest, context: RouteContext) {
  return withAuth(request, async (user) => {
    const { mailboxId } = await context.params;
    const result = await getWarmupMailbox({
      user: { id: user.id, orgId: user.orgId },
      mailboxId,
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
    const { mailboxId } = await context.params;
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
    }
    if (body.displayName === undefined && body.dailyVolumeCap === undefined) {
      return NextResponse.json(
        { error: 'Provide displayName and/or dailyVolumeCap.' },
        { status: 400 }
      );
    }
    if (body.dailyVolumeCap !== undefined && typeof body.dailyVolumeCap !== 'number') {
      return NextResponse.json(
        { error: 'dailyVolumeCap must be a number.' },
        { status: 400 }
      );
    }
    const result = await updateMailbox({
      user: { id: user.id, orgId: user.orgId },
      mailboxId,
      displayName: typeof body.displayName === 'string' ? body.displayName : undefined,
      dailyVolumeCap:
        typeof body.dailyVolumeCap === 'number' ? body.dailyVolumeCap : undefined,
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
