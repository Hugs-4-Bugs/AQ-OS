// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Follow-Up Tasks API (NEW-04, issue #210)
//
// POST /api/meetings/[id]/intelligence/follow-ups
//   Body: {tasks: [{title, dueAt?, priority?}]} (max 20)
//   Creates Task rows linked to the meeting (meetingId), its lead
//   (leadId, when the meeting has one) and the acting user — always
//   tenant-scoped to the meeting owner.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { withAuth } from '@/lib/auth-middleware';
import {
  createFollowUpTasks,
  MEETING_INTELLIGENCE_LIMITS,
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

      if (!Array.isArray(body.tasks)) {
        return NextResponse.json(
          {
            error: `tasks must be an array of {title, dueAt?, priority?} objects (at most ${MEETING_INTELLIGENCE_LIMITS.MAX_FOLLOW_UP_TASKS}).`,
          },
          { status: 400 }
        );
      }

      const tasks = body.tasks.map((task) => {
        if (typeof task !== 'object' || task === null) return { title: '' };
        const obj = task as Record<string, unknown>;
        return {
          title: typeof obj.title === 'string' ? obj.title : '',
          dueAt: typeof obj.dueAt === 'string' ? obj.dueAt : null,
          priority: typeof obj.priority === 'string' ? obj.priority : undefined,
        };
      });

      const result = await createFollowUpTasks({
        meetingId,
        userId: user.id,
        actorId: user.id,
        tasks,
      });

      if (!result.ok) {
        const status = result.code === 'not_found' ? 404 : 400;
        return NextResponse.json({ error: result.error, code: result.code }, { status });
      }

      return NextResponse.json({ tasks: result.tasks }, { status: 201 });
    } catch (error) {
      console.error('[Meeting Follow-Ups API] POST Error:', error);
      return NextResponse.json({ error: 'Failed to create follow-up tasks.' }, { status: 500 });
    }
  });
}
