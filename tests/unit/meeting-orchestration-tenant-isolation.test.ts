import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  resolveLead: vi.fn(),
  userSettingsFindUnique: vi.fn(),
  meetingCreate: vi.fn(),
  getUserAutonomyMode: vi.fn(),
  findAvailableSlots: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    userSettings: {
      findUnique: state.userSettingsFindUnique,
    },
    meeting: {
      create: state.meetingCreate,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: state.resolveLead,
}));

vi.mock('@/lib/meetings/calendar-intelligence', () => ({
  findAvailableSlots: state.findAvailableSlots,
}));

vi.mock('@/lib/meetings/autonomy-engine', () => ({
  getUserAutonomyMode: state.getUserAutonomyMode,
  setUserAutonomyMode: vi.fn(),
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: state.sendNotification,
}));

vi.mock('@/lib/meetings/platform-adapter', () => ({
  getMeetingAdapter: vi.fn(),
}));

vi.mock('@/lib/meetings/meeting-email', () => ({
  sendMeetingConfirmationToClient: vi.fn(),
  sendMeetingConfirmationToUser: vi.fn(),
}));

vi.mock('@/lib/meetings/meeting-reminders', () => ({
  scheduleReminders: vi.fn(),
  cancelReminders: vi.fn(),
}));

vi.mock('@/lib/meetings/crm-sync', () => ({
  syncMeetingToLead: vi.fn(),
  syncMeetingToDeal: vi.fn(),
  onMeetingCancelled: vi.fn(),
}));

import { orchestrateMeetingFromReply } from '@/lib/meetings/meeting-orchestration-service';

const meetingReply = {
  meetingRecommended: true,
  intent: 'meeting_request',
  sentiment: 'positive',
  fromEmail: 'prospect@example.test',
};

describe('reply-driven meeting orchestration tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });
    state.getUserAutonomyMode.mockResolvedValue('manual');
    state.userSettingsFindUnique.mockResolvedValue({
      meetingDurationDefault: 30,
      meetingPlatform: 'google_meet',
      meetingTimezone: 'UTC',
    });
    state.findAvailableSlots.mockResolvedValue([]);
    state.meetingCreate.mockResolvedValue({ id: 'meeting-1' });
    state.sendNotification.mockResolvedValue(undefined);
  });

  it('rejects a lead outside the authenticated owner scope before meeting work begins', async () => {
    const result = await orchestrateMeetingFromReply('user-b', 'lead-a', meetingReply);

    expect(state.resolveLead).toHaveBeenCalledWith('user-b', 'lead-a');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Lead not found');
    expect(state.getUserAutonomyMode).not.toHaveBeenCalled();
    expect(state.userSettingsFindUnique).not.toHaveBeenCalled();
    expect(state.findAvailableSlots).not.toHaveBeenCalled();
    expect(state.meetingCreate).not.toHaveBeenCalled();
    expect(state.sendNotification).not.toHaveBeenCalled();
  });

  it('continues for an owner-resolved lead using its verified details', async () => {
    state.resolveLead.mockResolvedValue({
      ok: true,
      lead: {
        id: 'lead-a',
        userId: 'user-a',
        orgId: null,
        isActive: true,
        deletedAt: null,
        businessName: 'Owner Company',
        ownerName: 'Lead Owner',
        email: 'owner@example.test',
      },
    });

    const result = await orchestrateMeetingFromReply('user-a', 'lead-a', meetingReply);

    expect(state.resolveLead).toHaveBeenCalledWith('user-a', 'lead-a');
    expect(result.success).toBe(true);
    expect(state.meetingCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'user-a',
        leadId: 'lead-a',
        title: 'Meeting with Owner Company',
      }),
    }));
    expect(state.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-a',
      message: expect.stringContaining('Owner Company'),
    }));
  });

  it('does not resolve a lead when the reply does not recommend a meeting', async () => {
    const result = await orchestrateMeetingFromReply('user-a', 'lead-a', {
      ...meetingReply,
      meetingRecommended: false,
    });

    expect(result.success).toBe(true);
    expect(state.resolveLead).not.toHaveBeenCalled();
    expect(state.meetingCreate).not.toHaveBeenCalled();
  });
});
