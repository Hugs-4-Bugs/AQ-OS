// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — POST /api/onboarding/feedback (NEW-09, issue #215)
// ═══════════════════════════════════════════════════════════════════
//
// Feedback loop for the onboarding experience. Contract:
//   { topic: string (1-100), message: string (1-5000), rating?: 1-5 }
//
// Behavior:
//   1. Validates bounds; rejects anything outside them (400).
//   2. Records an idempotent `feedback_submitted` adoption event.
//   3. Creates a REAL FeedbackReport record (the FeedbackReport model
//      exists in schema.prisma) with a unique ticket number.
//   4. Stores the numeric rating in the adoption-event metadata — the
//      FeedbackReport table has no rating column — and says so
//      honestly in the response.
// ═══════════════════════════════════════════════════════════════════

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { withAuth } from '@/lib/auth-middleware';
import { recordFeedbackSubmitted } from '@/lib/onboarding/adoption-recorders';

const TOPIC_MAX = 100;
const MESSAGE_MAX = 5000;

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function generateTicketNumber(): string {
  const year = new Date().getFullYear();
  const random = Math.floor(100000 + Math.random() * 900000);
  return `OB-${year}-${random}`;
}

interface ParsedFeedback {
  topic: string;
  message: string;
  rating?: number;
}

function parseFeedback(body: Record<string, unknown>): { ok: true; data: ParsedFeedback } | { ok: false; error: string } {
  const topicRaw = body.topic;
  const messageRaw = body.message;
  const ratingRaw = body.rating;

  if (typeof topicRaw !== 'string' || topicRaw.trim().length === 0) {
    return { ok: false, error: 'topic is required (1-100 characters)' };
  }
  if (topicRaw.length > TOPIC_MAX) {
    return { ok: false, error: `topic must be at most ${TOPIC_MAX} characters` };
  }
  if (typeof messageRaw !== 'string' || messageRaw.trim().length === 0) {
    return { ok: false, error: 'message is required (1-5000 characters)' };
  }
  if (messageRaw.length > MESSAGE_MAX) {
    return { ok: false, error: `message must be at most ${MESSAGE_MAX} characters` };
  }
  if (ratingRaw !== undefined && ratingRaw !== null) {
    const rating = Number(ratingRaw);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return { ok: false, error: 'rating must be an integer from 1 to 5 (optional)' };
    }
    return {
      ok: true,
      data: { topic: truncate(topicRaw.trim(), TOPIC_MAX), message: messageRaw.trim(), rating },
    };
  }
  return {
    ok: true,
    data: { topic: truncate(topicRaw.trim(), TOPIC_MAX), message: messageRaw.trim() },
  };
}

export async function POST(request: NextRequest) {
  return withAuth(request, async (user) => {
    try {
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
      }

      const parsed = parseFeedback(body);
      if (!parsed.ok) {
        return NextResponse.json(
          { error: parsed.error, code: 'VALIDATION' },
          { status: 400 }
        );
      }
      const { topic, message, rating } = parsed.data;

      // Create the REAL FeedbackReport record (model exists in
      // schema.prisma). Ticket numbers are retried on collision.
      let ticketNumber = generateTicketNumber();
      let feedbackRecordId: string | null = null;
      let feedbackRecordError: string | null = null;
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          const existing = await db.feedbackReport.findUnique({ where: { ticketNumber } });
          if (!existing) break;
          ticketNumber = generateTicketNumber();
        }
        const record = await db.feedbackReport.create({
          data: {
            userId: user.id,
            ticketNumber,
            type: 'onboarding_feedback',
            title: topic,
            description: message,
            severity: 'medium',
            priority: 'medium',
            status: 'new',
          },
          select: { id: true },
        });
        feedbackRecordId = record.id;
      } catch (error) {
        feedbackRecordError =
          error instanceof Error ? error.message : 'Failed to create FeedbackReport record';
        console.error('[OnboardingFeedback] FeedbackReport create failed:', error);
      }

      // Adoption event (idempotent). entityRef = ticket number when the
      // record exists, so the event points at the durable artifact.
      const eventResult = await recordFeedbackSubmitted({
        userId: user.id,
        entityRef: feedbackRecordId ? ticketNumber : '',
        metadata: {
          topic,
          rating,
          feedbackReportId: feedbackRecordId,
          feedbackReportCreated: !!feedbackRecordId,
        },
      });

      if (!feedbackRecordId) {
        // Honest degraded response: the durable FeedbackReport could
        // not be created; the feedback exists only as adoption-event
        // metadata.
        return NextResponse.json(
          {
            success: false,
            feedbackReportCreated: false,
            adoptionEventRecorded: eventResult.recorded,
            note: 'The FeedbackReport record could not be created; your feedback was stored as adoption-event metadata only.',
            error: feedbackRecordError ?? undefined,
          },
          { status: 503 }
        );
      }

      return NextResponse.json({
        success: true,
        ticketNumber,
        feedbackReportId: feedbackRecordId,
        feedbackReportCreated: true,
        adoptionEventRecorded: eventResult.recorded,
        adoptionEventDeduplicated: eventResult.deduplicated,
        ratingStoredIn: 'adoption_event_metadata',
        note: 'The numeric rating is stored in the adoption event metadata because the FeedbackReport table has no rating column.',
      });
    } catch (error) {
      console.error('[OnboardingFeedback] POST failed:', error);
      return NextResponse.json(
        { error: 'Failed to submit onboarding feedback' },
        { status: 500 }
      );
    }
  });
}
