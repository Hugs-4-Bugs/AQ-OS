// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Intelligence API (NEW-04, issue #210)
//
// GET /api/meetings/[id]/intelligence — fetch the meeting, its
//   structured intelligence row (facts with evidence, next actions,
//   proposed stage) and the follow-up tasks created from it.
// PUT /api/meetings/[id]/intelligence — manual upsert of validated
//   facts/next actions (source='manual').
//
// Recording/transcription is NOT supported here (separately gated,
// disabled by design) — see the extract route for the honest 501.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  getMeetingIntelligence,
  upsertMeetingIntelligence,
} from '@/lib/meetings/meeting-intelligence-service';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return withAuth(request, async (user) => {
    try {
      const { id: meetingId } = await params;
      if (!meetingId) {
        return NextResponse.json({ error: 'Meeting ID is required.' }, { status: 400 });
      }

      const bundle = await getMeetingIntelligence({ meetingId, userId: user.id });
      if (!bundle) {
        return NextResponse.json(
          { error: 'Meeting not found or you do not have access.' },
          { status: 404 }
        );
      }

      return NextResponse.json(bundle);
    } catch (error) {
      console.error('[Meeting Intelligence API] GET Error:', error);
      return NextResponse.json({ error: 'Failed to fetch meeting intelligence.' }, { status: 500 });
    }
  });
}

export async function PUT(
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

      const result = await upsertMeetingIntelligence({
        meetingId,
        userId: user.id,
        orgId: user.orgId ?? null,
        facts: body.facts,
        nextActions: body.nextActions,
        proposedStage:
          typeof body.proposedStage === 'string' && body.proposedStage ? body.proposedStage : null,
        stageReasoning:
          typeof body.stageReasoning === 'string' && body.stageReasoning ? body.stageReasoning : null,
        confidence: typeof body.confidence === 'string' ? body.confidence : undefined,
        source: 'manual',
      });

      if (!result.ok) {
        const status =
          result.code === 'not_found' ? 404
          : result.code === 'forbidden_state' ? 409
          : 400;
        return NextResponse.json({ error: result.error, code: result.code }, { status });
      }

      return NextResponse.json({ intelligence: result.intelligence });
    } catch (error) {
      console.error('[Meeting Intelligence API] PUT Error:', error);
      return NextResponse.json({ error: 'Failed to save meeting intelligence.' }, { status: 500 });
    }
  });
}
