// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Onboarding Feedback (NEW-09)
// ═══════════════════════════════════════════════════════════════════
// Covers: validation bounds (topic/message/rating), the real
// FeedbackReport persistence path (model exists in schema.prisma),
// the idempotent feedback_submitted adoption event, and honest
// degraded behavior when the FeedbackReport create fails.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  db: {
    feedbackReport: { findUnique: vi.fn(), create: vi.fn() },
    adoptionEvent: { create: vi.fn() },
  },
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (_request: unknown, handler: (user: { id: string; orgId: string | null }) => Promise<unknown>) =>
      handler({ id: 'user-1', orgId: null })
  ),
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    NextResponse: {
      ...actual.NextResponse,
      json: (body: unknown, init?: { status?: number }) => ({
        status: init?.status ?? 200,
        body,
        json: async () => body,
      }),
    },
  };
});

import { db } from '@/lib/db';
import { POST } from '@/app/api/onboarding/feedback/route';

const mockDb = db as unknown as {
  feedbackReport: {
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  adoptionEvent: { create: ReturnType<typeof vi.fn> };
};

const mockDbAny = db as unknown as Record<string, { [fn: string]: ReturnType<typeof vi.fn> }>;

function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://x/api/onboarding/feedback', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.feedbackReport.findUnique.mockResolvedValue(null);
  mockDb.feedbackReport.create.mockImplementation(
    async ({ data }: { data: { ticketNumber: string } }) => ({
      id: 'fb-1',
      ...data,
    })
  );
  mockDb.adoptionEvent.create.mockResolvedValue({ id: 'evt-1' });
});

describe('validation bounds', () => {
  it('valid submission creates a FeedbackReport and records the adoption event', async () => {
    const res = (await POST(makeRequest({
      topic: 'Guide clarity',
      message: 'The research step explanation was clear.',
      rating: 4,
    }))) as unknown as {
      status: number;
      body: { success: boolean; ticketNumber: string; feedbackReportCreated: boolean; adoptionEventRecorded: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.feedbackReportCreated).toBe(true);
    expect(res.body.adoptionEventRecorded).toBe(true);
    expect(res.body.ticketNumber).toMatch(/^OB-\d{4}-\d{6}$/);

    // Real FeedbackReport row with the mapped contract fields.
    const createCall = mockDb.feedbackReport.create.mock.calls[0][0].data;
    expect(createCall.userId).toBe('user-1');
    expect(createCall.type).toBe('onboarding_feedback');
    expect(createCall.title).toBe('Guide clarity');
    expect(createCall.description).toBe('The research step explanation was clear.');

    // Adoption event carries the ticket as entityRef + rating in metadata.
    const eventCall = mockDb.adoptionEvent.create.mock.calls[0][0].data;
    expect(eventCall.eventType).toBe('feedback_submitted');
    expect(eventCall.entityRef).toBe(res.body.ticketNumber);
    expect(eventCall.metadata).toContain('"rating":4');
  });

  it('rating is optional', async () => {
    const res = (await POST(makeRequest({
      topic: 'No rating',
      message: 'Some feedback without a rating.',
    }))) as unknown as { status: number };
    expect(res.status).toBe(200);
  });

  it('missing or empty topic is rejected', async () => {
    for (const topic of [undefined, '', '   ']) {
      const res = (await POST(makeRequest({ topic, message: 'x'.repeat(10) }))) as unknown as {
        status: number;
      };
      expect(res.status).toBe(400);
    }
  });

  it('topic longer than 100 characters is rejected; exactly 100 is accepted', async () => {
    const tooLong = (await POST(makeRequest({ topic: 'a'.repeat(101), message: 'm'.repeat(10) }))) as unknown as {
      status: number;
    };
    expect(tooLong.status).toBe(400);

    const ok = (await POST(makeRequest({ topic: 'a'.repeat(100), message: 'm'.repeat(10) }))) as unknown as {
      status: number;
    };
    expect(ok.status).toBe(200);
  });

  it('missing or empty message is rejected', async () => {
    for (const message of [undefined, '', '   ']) {
      const res = (await POST(makeRequest({ topic: 't', message }))) as unknown as { status: number };
      expect(res.status).toBe(400);
    }
  });

  it('message longer than 5000 characters is rejected; exactly 5000 is accepted', async () => {
    const tooLong = (await POST(makeRequest({ topic: 't', message: 'x'.repeat(5001) }))) as unknown as {
      status: number;
    };
    expect(tooLong.status).toBe(400);
    const ok = (await POST(makeRequest({ topic: 't', message: 'x'.repeat(5000) }))) as unknown as {
      status: number;
    };
    expect(ok.status).toBe(200);
  });

  it('rating outside 1-5 (or non-integer) is rejected', async () => {
    for (const rating of [0, 6, -1, 3.5, 'high']) {
      const res = (await POST(makeRequest({ topic: 't', message: 'm'.repeat(10), rating }))) as unknown as {
        status: number;
      };
      expect(res.status).toBe(400);
    }
  });

  it('rating boundaries 1 and 5 are accepted', async () => {
    for (const rating of [1, 5]) {
      const res = (await POST(makeRequest({ topic: 't', message: 'm'.repeat(10), rating }))) as unknown as {
        status: number;
      };
      expect(res.status).toBe(200);
    }
  });

  it('invalid JSON body is rejected with 400', async () => {
    const res = (await POST(makeRequest('not json'))) as unknown as { status: number };
    expect(res.status).toBe(400);
  });

  it('the response states honestly where the rating is stored', async () => {
    const res = (await POST(makeRequest({
      topic: 't',
      message: 'm'.repeat(20),
      rating: 3,
    }))) as unknown as { body: { ratingStoredIn: string; note: string } };
    expect(res.body.ratingStoredIn).toBe('adoption_event_metadata');
    expect(res.body.note).toContain('no rating column');
  });
});

describe('FeedbackReport persistence path', () => {
  it('retries ticket-number collisions before creating', async () => {
    let calls = 0;
    mockDb.feedbackReport.findUnique.mockImplementation(async () => {
      calls += 1;
      return calls < 3 ? { id: 'existing' } : null; // two collisions, then free
    });
    const res = (await POST(makeRequest({
      topic: 't',
      message: 'm'.repeat(20),
    }))) as unknown as { status: number; body: { success: boolean } };
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockDb.feedbackReport.findUnique.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('FeedbackReport create failure degrades honestly (adoption event only)', async () => {
    mockDb.feedbackReport.create.mockRejectedValue(new Error('db write failed'));
    const res = (await POST(makeRequest({
      topic: 't',
      message: 'm'.repeat(20),
    }))) as unknown as {
      status: number;
      body: {
        success: boolean;
        feedbackReportCreated: boolean;
        adoptionEventRecorded: boolean;
        note: string;
      };
    };
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.feedbackReportCreated).toBe(false);
    // The feedback is NOT lost — it lives in adoption-event metadata.
    expect(res.body.adoptionEventRecorded).toBe(true);
    expect(res.body.note).toContain('adoption-event metadata only');

    const eventCall = mockDbAny.adoptionEvent.create.mock.calls[0][0].data;
    expect(eventCall.entityRef).toBe('');
    expect(eventCall.metadata).toContain('"feedbackReportCreated":false');
  });

  it('adoption-event failure never breaks the response', async () => {
    mockDb.adoptionEvent.create.mockRejectedValue(new Error('telemetry down'));
    const res = (await POST(makeRequest({
      topic: 't',
      message: 'm'.repeat(20),
    }))) as unknown as {
      status: number;
      body: { success: boolean; adoptionEventRecorded: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.adoptionEventRecorded).toBe(false);
  });

  it('duplicate feedback submissions dedupe the adoption event (P2002 no-op)', async () => {
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    mockDb.adoptionEvent.create.mockRejectedValue(p2002);
    const res = (await POST(makeRequest({
      topic: 't',
      message: 'm'.repeat(20),
    }))) as unknown as {
      status: number;
      body: { adoptionEventRecorded: boolean; adoptionEventDeduplicated: boolean };
    };
    expect(res.status).toBe(200);
    expect(res.body.adoptionEventRecorded).toBe(true);
    expect(res.body.adoptionEventDeduplicated).toBe(true);
  });
});
