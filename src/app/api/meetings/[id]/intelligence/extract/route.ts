// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Intelligence Extraction API (NEW-04, #210)
//
// POST /api/meetings/[id]/intelligence/extract — run the PURE,
// rules-based extractor over the meeting's post-meeting notes and
// persist the structured facts/next actions/proposed stage.
//
// HONEST BOUNDARY: recording/transcription is separately gated and
// DISABLED. A request with {mode: 'recording'} (or 'transcription') is
// refused with 501 and a truthful message — there is no recording
// feature to call.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  assertSupportedExtractionMode,
  extractFromNotes,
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

      let body: Record<string, unknown> = {};
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        body = {}; // empty body is fine — default extraction mode is notes
      }

      // Honest refusal for recording/transcription modes (disabled by design).
      const modeCheck = assertSupportedExtractionMode(body.mode);
      if (!modeCheck.ok) {
        return NextResponse.json(
          { error: modeCheck.error, code: 'RECORDING_TRANSCRIPTION_DISABLED' },
          { status: modeCheck.status }
        );
      }

      const result = await extractFromNotes({ meetingId, userId: user.id });
      if (!result.ok) {
        const status = result.code === 'not_found' ? 404 : 400;
        return NextResponse.json({ error: result.error, code: result.code }, { status });
      }

      return NextResponse.json({
        intelligence: result.intelligence,
        classification: {
          facts: result.classification.facts,
          nextActions: result.classification.nextActions,
          proposedStage: result.classification.proposedStage,
          stageReasoning: result.classification.stageReasoning,
          confidence: result.classification.confidence,
          analyzedChars: result.classification.analyzedChars,
          truncated: result.classification.truncated,
        },
      });
    } catch (error) {
      console.error('[Meeting Intelligence Extract API] POST Error:', error);
      return NextResponse.json({ error: 'Failed to extract meeting intelligence.' }, { status: 500 });
    }
  });
}
