// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Onboarding Adoption Summary (NEW-09, #250)
// ═══════════════════════════════════════════════════════════════════
// Covers: GET /api/onboarding/adoption — observed completion math
// (3/12 → 25%), honest zero-events state, workspace tenant scoping
// (via mocked where clauses), and the 30-day window filter.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/lib/db', () => ({
  db: {
    adoptionEvent: { findMany: vi.fn() },
  },
}));

// The route uses withAuth; control the acting user per test.
vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    async (
      _request: unknown,
      handler: (user: { id: string; orgId: string | null; role: string; plan: string }) => Promise<unknown>
    ) => handler(currentUser)
  ),
}));

// Preserve NextRequest; replace NextResponse.json with a plain object
// so assertions can read status/body directly (repo convention).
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
import { GET as adoptionGET } from '@/app/api/onboarding/adoption/route';

const mockDb = db as unknown as {
  adoptionEvent: { findMany: ReturnType<typeof vi.fn> };
};

/** (user for the current test — withAuth mock hands this to the route) */
let currentUser: { id: string; orgId: string | null; role: string; plan: string };

interface EventRow {
  userId: string;
  eventType: string;
  occurredAt: Date;
}

/** Route issues two findMany calls: all-time scope + 30d window. */
function mockEvents(allTime: EventRow[], windowed: EventRow[]) {
  mockDb.adoptionEvent.findMany.mockImplementation(
    async (args: { where?: Record<string, unknown> }) => {
      const hasWindow =
        !!args?.where && 'occurredAt' in (args.where as Record<string, unknown>);
      return hasWindow ? windowed : allTime;
    }
  );
}

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}

beforeEach(() => {
  vi.clearAllMocks();
  currentUser = { id: 'user-1', orgId: null, role: 'owner', plan: 'free' };
});

describe('GET /api/onboarding/adoption — observed math', () => {
  it('3 distinct marked steps of 12 → 25% completion (observed)', async () => {
    mockEvents(
      [
        { userId: 'user-1', eventType: 'guide_step_completed:connect_account', occurredAt: daysAgo(40) },
        { userId: 'user-1', eventType: 'guide_step_completed:discover_leads', occurredAt: daysAgo(39) },
        { userId: 'user-1', eventType: 'guide_step_completed:review_research', occurredAt: daysAgo(38) },
        // Duplicate marker for the same step (second member) must NOT
        // inflate the distinct-step count.
        { userId: 'user-2', eventType: 'guide_step_completed:discover_leads', occurredAt: daysAgo(37) },
      ],
      []
    );
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      status: number;
      body: {
        onboarding: { stepsDone: number; totalSteps: number; completionRate: number };
      };
    };
    expect(res.status).toBe(200);
    expect(res.body.onboarding.stepsDone).toBe(3);
    expect(res.body.onboarding.totalSteps).toBe(12);
    expect(res.body.onboarding.completionRate).toBe(0.25);
  });

  it('zero events → honest zeros with an observed-zero note', async () => {
    mockEvents([], []);
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      status: number;
      body: {
        onboarding: { stepsDone: number; totalSteps: number; completionRate: number; note: string };
        activeUsers: { count: number; note: string };
        eventsByType: Record<string, number>;
        totalEventsLast30d: number;
        note?: string;
      };
    };
    expect(res.status).toBe(200);
    expect(res.body.onboarding.stepsDone).toBe(0);
    expect(res.body.onboarding.completionRate).toBe(0);
    expect(res.body.activeUsers.count).toBe(0);
    expect(res.body.eventsByType).toEqual({});
    expect(res.body.totalEventsLast30d).toBe(0);
    expect(res.body.onboarding.note).toContain('observed zeros');
    expect(res.body.note).toContain('observed zeros');
  });

  it('active users counts DISTINCT users with events in the window', async () => {
    mockEvents(
      [
        { userId: 'user-1', eventType: 'first_lead_discovered', occurredAt: daysAgo(1) },
        { userId: 'user-1', eventType: 'guide_completed', occurredAt: daysAgo(2) },
        { userId: 'user-2', eventType: 'education_article_viewed', occurredAt: daysAgo(3) },
      ],
      [
        { userId: 'user-1', eventType: 'first_lead_discovered', occurredAt: daysAgo(1) },
        { userId: 'user-1', eventType: 'guide_completed', occurredAt: daysAgo(2) },
        { userId: 'user-2', eventType: 'education_article_viewed', occurredAt: daysAgo(3) },
      ]
    );
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      body: { activeUsers: { count: number }; totalEventsLast30d: number };
    };
    expect(res.body.activeUsers.count).toBe(2);
    expect(res.body.totalEventsLast30d).toBe(3);
  });

  it('event counts by type come from the observed window rows', async () => {
    mockEvents(
      [
        { userId: 'user-1', eventType: 'first_lead_discovered', occurredAt: daysAgo(1) },
      ],
      [
        { userId: 'user-1', eventType: 'education_article_viewed', occurredAt: daysAgo(2) },
        { userId: 'user-2', eventType: 'education_article_viewed', occurredAt: daysAgo(3) },
        { userId: 'user-1', eventType: 'feedback_submitted', occurredAt: daysAgo(4) },
      ]
    );
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      body: { eventsByType: Record<string, number> };
    };
    expect(res.body.eventsByType).toEqual({
      education_article_viewed: 2,
      feedback_submitted: 1,
    });
  });

  it('corrupted step ids never inflate the completion rate', async () => {
    mockEvents(
      [
        { userId: 'user-1', eventType: 'guide_step_completed:not_a_step', occurredAt: daysAgo(1) },
        { userId: 'user-1', eventType: 'guide_step_completed:discover_leads', occurredAt: daysAgo(2) },
      ],
      [
        { userId: 'user-1', eventType: 'guide_step_completed:discover_leads', occurredAt: daysAgo(2) },
      ]
    );
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      body: { onboarding: { stepsDone: number; completionRate: number } };
    };
    expect(res.body.onboarding.stepsDone).toBe(1);
    expect(res.body.onboarding.completionRate).toBe(0.08);
  });
});

describe('GET /api/onboarding/adoption — tenant scoping', () => {
  it('org user: both queries scope where on orgId only', async () => {
    currentUser = { id: 'user-1', orgId: 'org-1', role: 'member', plan: 'pro' };
    mockEvents([], []);
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as { status: number };
    expect(res.status).toBe(200);

    const wheres = mockDb.adoptionEvent.findMany.mock.calls.map(
      (call) => (call[0] as { where: Record<string, unknown> }).where
    );
    expect(wheres).toHaveLength(2);
    for (const where of wheres) {
      expect(where.orgId).toBe('org-1');
      expect(where.userId).toBeUndefined();
    }
    // Scope surfaced honestly in the response.
    const body = (res as unknown as { body: { scope: { orgId: string | null; userId: string | null } } }).body;
    expect(body.scope.orgId).toBe('org-1');
    expect(body.scope.userId).toBeNull();
  });

  it('personal user: both queries scope where on userId only', async () => {
    currentUser = { id: 'user-1', orgId: null, role: 'owner', plan: 'free' };
    mockEvents([], []);
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as { status: number };
    expect(res.status).toBe(200);

    const wheres = mockDb.adoptionEvent.findMany.mock.calls.map(
      (call) => (call[0] as { where: Record<string, unknown> }).where
    );
    expect(wheres).toHaveLength(2);
    for (const where of wheres) {
      expect(where.userId).toBe('user-1');
      expect(where.orgId).toBeUndefined();
    }
    const body = (res as unknown as { body: { scope: { orgId: string | null; userId: string | null } } }).body;
    expect(body.scope.userId).toBe('user-1');
    expect(body.scope.orgId).toBeNull();
  });

  it('the window query adds occurredAt >= ~30 days ago on top of the scope', async () => {
    mockEvents([], []);
    const before = Date.now();
    await adoptionGET(new NextRequest('http://x/api/onboarding/adoption'));
    const after = Date.now();

    const windowCall = mockDb.adoptionEvent.findMany.mock.calls.find(
      (call) => 'occurredAt' in ((call[0] as { where: Record<string, unknown> }).where)
    );
    expect(windowCall).toBeDefined();
    const where = (windowCall![0] as { where: { userId: string; occurredAt: { gte: Date } } }).where;
    expect(where.userId).toBe('user-1');
    const gte = where.occurredAt.gte.getTime();
    // Window start is exactly 30 days ago (allow test-run slack).
    const thirtyDaysAgoLower = before - 31 * 24 * 60 * 60 * 1000;
    const thirtyDaysAgoUpper = after - 29 * 24 * 60 * 60 * 1000;
    expect(gte).toBeGreaterThanOrEqual(thirtyDaysAgoLower);
    expect(gte).toBeLessThanOrEqual(thirtyDaysAgoUpper);
    // The window response says which window it used.
  });

  it('reports the 30-day window in the response', async () => {
    mockEvents([], []);
    const res = (await adoptionGET(
      new NextRequest('http://x/api/onboarding/adoption')
    )) as unknown as {
      body: { windowDays: number; activeUsers: { windowDays: number } };
    };
    expect(res.body.windowDays).toBe(30);
    expect(res.body.activeUsers.windowDays).toBe(30);
  });
});
