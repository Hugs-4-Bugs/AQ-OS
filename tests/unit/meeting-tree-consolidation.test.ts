// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting tree consolidation regression tests
// NEW-01 §2.3 (issues #207, #221)
//
// Verified defects fixed by the consolidation:
//   1. Stage-transition conflict: completing a meeting via
//      PATCH /api/meetings/[id]/status (Tree B crm-sync) jumped the lead
//      straight to `negotiation`, while POST /api/meetings/[id]/complete
//      (root orchestration, E2E-verified) persists `meeting_completed`.
//      The SAME business event produced two different lead stages.
//      Both paths now persist the canonical `meeting_completed`.
//   2. Duplicate in-app reminders: processDueReminders wrote a direct
//      db.notification.create row AND called sendNotification (which
//      persists its own record) — two in-app notifications per reminder.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  moves: [] as Array<{ leadId: string; stage: string; userId: string }>,
  notifications: [] as Array<Record<string, unknown>>,
  directCreates: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/db', () => ({
  db: {
    meeting: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    leadActivity: { create: vi.fn(async () => ({})) },
    lead: { update: vi.fn(async () => ({})) },
    deal: { update: vi.fn(async () => ({})) },
    notification: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.directCreates.push(args.data);
        return { id: 'notif-direct' };
      }),
    },
    meetingReminder: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
    },
    auditLog: { create: vi.fn(async () => ({})) },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: vi.fn(() => true),
}));

vi.mock('@/lib/meeting-orchestration-service', () => ({
  assertMeetingLinkedResourcesAccessible: vi.fn(async () => true),
}));

vi.mock('@/lib/pipeline-service', () => ({
  moveLeadToStage: vi.fn(async (leadId: string, stage: string, userId: string) => {
    state.moves.push({ leadId, stage, userId });
    return { success: true };
  }),
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: vi.fn(async (params: Record<string, unknown>) => {
    state.notifications.push(params);
    return { success: true };
  }),
  sendTelegramNotification: vi.fn(async () => ({ success: true })),
  sendWhatsAppNotification: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/meetings/meeting-email', () => ({
  sendMeetingReminderToClient: vi.fn(async () => ({ sent: true })),
  sendMeetingReminderToUser: vi.fn(async () => ({ sent: true })),
}));

import { MEETING_STAGE_TRANSITIONS, onMeetingCompleted } from '@/lib/meetings/crm-sync';
import { processDueReminders } from '@/lib/meetings/meeting-reminders';
import { moveLeadToStage } from '@/lib/pipeline-service';
import { sendNotification } from '@/lib/notification-engine';
import { db } from '@/lib/db';

beforeEach(() => {
  state.moves.length = 0;
  state.notifications.length = 0;
  state.directCreates.length = 0;
  vi.mocked(moveLeadToStage).mockClear();
  vi.mocked(sendNotification).mockClear();
});

describe('meeting completion stage unification (NEW-01)', () => {
  it('the completed transition map persists canonical meeting_completed — not a negotiation jump', () => {
    expect(MEETING_STAGE_TRANSITIONS.completed).toEqual({
      meeting_scheduled: 'meeting_completed',
      interested: 'meeting_completed',
    });
  });

  it('onMeetingCompleted advances a meeting_scheduled lead to meeting_completed', async () => {
    vi.mocked(db.meeting.findUnique).mockResolvedValueOnce({
      id: 'meet-1',
      userId: 'user-1',
      leadId: 'lead-1',
      dealId: null,
      title: 'Discovery call',
      status: 'scheduled',
      durationMinutes: 30,
      platform: 'google_meet',
      lead: { id: 'lead-1', stage: 'meeting_scheduled', businessName: 'Lead Co' },
      deal: null,
    } as never);

    const result = await onMeetingCompleted('meet-1');
    expect(result.errors).toEqual([]);
    expect(state.moves).toEqual([{ leadId: 'lead-1', stage: 'meeting_completed', userId: 'user-1' }]);
  });

  it('both completion routes share one contract (map values are all canonical)', async () => {
    const { isCanonicalStage } = await import('@/lib/lead-stage-vocabulary');
    for (const target of Object.values(MEETING_STAGE_TRANSITIONS.completed)) {
      expect(isCanonicalStage(target)).toBe(true);
    }
    // Regression guard: the old contradictory value must be gone.
    expect(Object.values(MEETING_STAGE_TRANSITIONS.completed)).not.toContain('negotiation');
  });
});

describe('meeting reminders — single in-app notification (NEW-01)', () => {
  it('processDueReminders dispatches the in-app reminder exactly once (no direct duplicate row)', async () => {
    const soon = new Date(Date.now() + 10 * 60_000);
    vi.mocked(db.meetingReminder.findMany).mockResolvedValueOnce([
      {
        id: 'rem-1',
        meetingId: 'meet-1',
        userId: 'user-1',
        type: 'both',
        minutesBefore: 30,
        sent: false,
        remindAt: new Date(Date.now() - 60_000),
        meeting: {
          id: 'meet-1',
          userId: 'user-1',
          leadId: null,
          dealId: null,
          title: 'Sync',
          description: null,
          startDateTime: soon,
          endDateTime: new Date(soon.getTime() + 30 * 60_000),
          timezone: 'UTC',
          meetingUrl: null,
          platform: 'google_meet',
          attendees: [],
          status: 'scheduled',
          lead: { ownerName: null, email: null },
          user: { name: 'User One', email: 'user@example.test', company: null },
        },
      },
    ] as never);

    const result = await processDueReminders();
    expect(result.sent).toBe(1);

    // Exactly ONE in-app dispatch — through the notification engine.
    expect(state.notifications).toHaveLength(1);
    expect(state.notifications[0].type).toBe('meeting_reminder');
    // And ZERO direct db.notification.create rows (the old duplicate).
    expect(state.directCreates).toHaveLength(0);
  });
});
