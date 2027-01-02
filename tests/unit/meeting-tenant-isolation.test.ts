import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  leadFindFirst: vi.fn(),
  dealFindFirst: vi.fn(),
  meetingCreate: vi.fn(),
  getActiveWorkspaceId: vi.fn(),
  canAccessLead: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: { findFirst: state.leadFindFirst },
    deal: { findFirst: state.dealFindFirst },
    meeting: { create: state.meetingCreate },
  },
}));

vi.mock('@/lib/workspace-context', () => ({
  getActiveWorkspaceIdForUser: state.getActiveWorkspaceId,
}));

vi.mock('@/lib/lead-resolution', () => ({
  canUserAccessLead: state.canAccessLead,
}));

vi.mock('@/lib/google-oauth', () => ({ getValidCalendarAccessToken: vi.fn() }));
vi.mock('@/lib/email', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/app-url', () => ({ getAppUrl: vi.fn(() => 'http://localhost:3000') }));
vi.mock('@/lib/meeting/meeting-email', () => ({
  sendMeetingConfirmationToClient: vi.fn(),
  sendMeetingUpdateToClient: vi.fn(),
  sendMeetingCancellationToClient: vi.fn(),
  sendMeetingReminderToClient: vi.fn(),
  sendMeetingNotificationToUser: vi.fn(),
}));
vi.mock('@/lib/meeting/crm-sync', () => ({
  validateStageTransition: vi.fn(() => ({ valid: true })),
  updateDealAfterMeeting: vi.fn(),
}));
vi.mock('@/lib/meeting/meeting-reminders', () => ({
  createMeetingReminders: vi.fn(),
  cancelMeetingReminders: vi.fn(),
  rescheduleMeetingReminders: vi.fn(),
}));

import { createGoogleMeetMeeting } from '@/lib/meeting-orchestration-service';

function params(extra: Record<string, unknown> = {}) {
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  return {
    title: 'Tenant isolation test',
    startDateTime: start.toISOString(),
    endDateTime: end.toISOString(),
    platform: 'custom',
    ...extra,
  };
}

describe('meeting CRM link tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.getActiveWorkspaceId.mockResolvedValue(null);
    state.canAccessLead.mockReturnValue(false);
    state.leadFindFirst.mockResolvedValue({
      id: 'lead-a',
      userId: 'user-a',
      orgId: 'workspace-a',
    });
    state.dealFindFirst.mockResolvedValue({
      id: 'deal-a',
      leadId: 'lead-a',
      lead: { userId: 'user-a', orgId: 'workspace-a', isActive: true },
    });
  });

  it('rejects a meeting linked to another tenant lead before external calendar work', async () => {
    await expect(
      createGoogleMeetMeeting('user-b', params({ leadId: 'lead-a' }) as never)
    ).rejects.toThrow('LEAD_ACCESS_DENIED');

    expect(state.meetingCreate).not.toHaveBeenCalled();
  });

  it('rejects a meeting linked to another tenant deal', async () => {
    await expect(
      createGoogleMeetMeeting('user-b', params({ dealId: 'deal-a' }) as never)
    ).rejects.toThrow('DEAL_ACCESS_DENIED');

    expect(state.meetingCreate).not.toHaveBeenCalled();
  });

  it('rejects a deal whose parent lead differs from the supplied lead', async () => {
    state.canAccessLead.mockReturnValue(true);
    state.leadFindFirst.mockResolvedValue({
      id: 'lead-a',
      userId: 'user-b',
      orgId: null,
    });
    state.dealFindFirst.mockResolvedValue({
      id: 'deal-a',
      leadId: 'lead-other',
      lead: { userId: 'user-b', orgId: null, isActive: true },
    });

    await expect(
      createGoogleMeetMeeting('user-b', params({ leadId: 'lead-a', dealId: 'deal-a' }) as never)
    ).rejects.toThrow('DEAL_LEAD_MISMATCH');

    expect(state.meetingCreate).not.toHaveBeenCalled();
  });
});
