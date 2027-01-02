// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Pipeline Update API (NEW-04, issue #210)
//
// POST /api/meetings/[id]/intelligence/pipeline-update
//   {action: 'confirm'} — apply the proposed stage via the EXISTING
//     moveLeadToStage (never bypassing its validation) and mark the
//     intelligence row confirmed.
//   {action: 'reject'}  — mark the proposal rejected; the lead is
//     never touched.
//
// Both actions are only valid while the proposal is 'pending' — a
// confirmed or rejected decision is final for that proposal.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  confirmPipelineUpdate,
  rejectPipelineUpdate,
} from '@/lib/meetings/meeting-intelligence-service';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { id: meetingId } = await params;
      if (!meetingId) {
        return NextResponse.json({ error: 'Meeting ID is required.' }, { status: 400 });
      }

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
      }

      const action = typeof body.action === 'string' ? body.action : '';
      if (action !== 'confirm' && action !== 'reject') {
        return NextResponse.json(
          { error: "action must be 'confirm' or 'reject'." },
          { status: 400 }
        );
      }

      const result =
        action === 'confirm'
          ? await confirmPipelineUpdate({ meetingId, userId: user.id })
          : await rejectPipelineUpdate({ meetingId, userId: user.id });

      if (!result.ok) {
        const status =
          result.code === 'not_found' ? 404
          : result.code === 'forbidden_state' ? 409
          : result.code === 'pipeline_error' ? 422
          : 400;
        return NextResponse.json({ error: result.error, code: result.code }, { status });
      }

      return NextResponse.json({ intelligence: result.intelligence });
    } catch (error) {
      console.error('[Meeting Pipeline Update API] POST Error:', error);
      return NextResponse.json({ error: 'Failed to update pipeline proposal.' }, { status: 500 });
    }
  });
}
