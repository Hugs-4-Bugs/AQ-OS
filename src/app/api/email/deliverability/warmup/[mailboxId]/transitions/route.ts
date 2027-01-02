// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/email/deliverability/warmup/[mailboxId]/transitions
// (NEW-02, issue #226)
//
// The governed lifecycle transitions, every one owner/admin-gated:
//   { action: 'start_evaluation', providerKey } — not_configured→evaluation
//   { action: 'begin_warming' }   — provisioned→warming (ramp stage 1 + cap)
//   { action: 'pause', reason? }  — warming/active→paused
//   { action: 'resume' }          — paused→warming (or active when the
//                                   ramp schedule was completed)
//   { action: 'stop' }            — any non-stopped→stopped (TERMINAL)
//   { action: 'recover' }         — failed→warming, only after a
//                                   successful health probe
//   { action: 'advance_ramp_stage' } — next stage; past the final
//                                   stage → active
//
// provisioning is NOT here: it is a provider-authorization gate that
// refuses honestly today (no authorized contract exists) — see
// /api/email/deliverability/warmup/providers. No transition causes
// any warmup email to be sent.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  advanceRampStage,
  beginWarming,
  pauseMailbox,
  recoverMailbox,
  resumeMailbox,
  startEvaluation,
  stopMailbox,
} from '@/lib/email/warmup/warmup-lifecycle-service';

type RouteContext = { params: Promise<{ mailboxId: string }> };

const ACTIONS = [
  'start_evaluation',
  'begin_warming',
  'pause',
  'resume',
  'stop',
  'recover',
  'advance_ramp_stage',
] as const;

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
    const action = typeof body.action === 'string' ? body.action : '';
    if (!ACTIONS.includes(action as (typeof ACTIONS)[number])) {
      return NextResponse.json(
        { error: `action must be one of: ${ACTIONS.join(', ')}.` },
        { status: 400 }
      );
    }
    if (action === 'start_evaluation' && typeof body.providerKey !== 'string') {
      return NextResponse.json(
        { error: 'providerKey is required for start_evaluation.' },
        { status: 400 }
      );
    }
    if (body.reason !== undefined && typeof body.reason !== 'string') {
      return NextResponse.json({ error: 'reason must be a string.' }, { status: 400 });
    }

    const sessionUser = { id: user.id, orgId: user.orgId };
    let result;
    switch (action) {
      case 'start_evaluation':
        result = await startEvaluation({
          user: sessionUser,
          mailboxId,
          providerKey: body.providerKey as string,
        });
        break;
      case 'begin_warming':
        result = await beginWarming({ user: sessionUser, mailboxId });
        break;
      case 'pause':
        result = await pauseMailbox({
          user: sessionUser,
          mailboxId,
          reason: typeof body.reason === 'string' ? body.reason : undefined,
        });
        break;
      case 'resume':
        result = await resumeMailbox({ user: sessionUser, mailboxId });
        break;
      case 'stop':
        result = await stopMailbox({ user: sessionUser, mailboxId });
        break;
      case 'recover':
        result = await recoverMailbox({ user: sessionUser, mailboxId });
        break;
      default:
        result = await advanceRampStage({ user: sessionUser, mailboxId });
        break;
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
