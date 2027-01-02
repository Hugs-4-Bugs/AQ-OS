import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  meetingFindUnique: vi.fn(),
  meetingUpdate: vi.fn(),
  leadUpdate: vi.fn(),
  dealUpdate: vi.fn(),
  leadActivityCreate: vi.fn(),
  auditLogCreate: vi.fn(),
  assertLinkedResources: vi.fn(),
  moveLeadToStage: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    meeting: {
      findUnique: state.meetingFindUnique,
      update: state.meetingUpdate,
    },
    lead: {
      update: state.leadUpdate,
    },
    deal: {
      update: state.dealUpdate,
    },
    leadActivity: {
      create: state.leadActivityCreate,
    },
    auditLog: {
      create: state.auditLogCreate,
    },
  },
}));

vi.mock('@/lib/meeting-orchestration-service', () => ({
  assertMeetingLinkedResourcesAccessible: state.assertLinkedResources,
}));

vi.mock('@/lib/pipeline-service', () => ({
  moveLeadToStage: state.moveLeadToStage,
}));

vi.mock('@/lib/notification-engine', () => ({
  sendNotification: state.sendNotification,
}));

import {
  onMeetingCancelled,
  onMeetingCompleted,
  syncMeetingToDeal,
  syncMeetingToLead,
} from '@/lib/meetings/crm-sync';

const meeting = {
  id: 'meeting-1',
  userId: 'meeting-owner',
  leadId: 'foreign-lead',
  dealId: 'foreign-deal',
  lead: {
    id: 'foreign-lead',
    stage: 'interested',
    businessName: 'Foreign Company',
  },
  deal: {
    id: 'foreign-deal',
    notes: 'existing notes',
    projectType: 'Consulting',
    status: 'open',
  },
  title: 'Introductory meeting',
  status: 'scheduled',
  startDateTime: new Date('2026-12-27T10:00:00.000Z'),
  endDateTime: new Date('2026-12-27T10:30:00.000Z'),
  durationMinutes: 30,
  platform: 'google_meet',
};

describe('meeting CRM sync tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.meetingFindUnique.mockResolvedValue(meeting);
    state.assertLinkedResources.mockRejectedValue(new Error('LEAD_ACCESS_DENIED'));
    state.meetingUpdate.mockResolvedValue({ id: 'meeting-1' });
    state.leadUpdate.mockResolvedValue({ id: 'foreign-lead' });
    state.dealUpdate.mockResolvedValue({ id: 'foreign-deal' });
    state.leadActivityCreate.mockResolvedValue({ id: 'activity-1' });
    state.auditLogCreate.mockResolvedValue({ id: 'audit-1' });
    state.sendNotification.mockResolvedValue(undefined);
  });

  it('blocks lead sync before writing any foreign lead activity or audit event', async () => {
    const result = await syncMeetingToLead('meeting-1');

    expect(state.assertLinkedResources).toHaveBeenCalledWith('meeting-owner', {
      leadId: 'foreign-lead',
    });
    expect(result.success).toBe(false);
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.leadActivityCreate).not.toHaveBeenCalled();
    expect(state.auditLogCreate).not.toHaveBeenCalled();
  });

  it('blocks deal sync before writing foreign deal notes or lead activity', async () => {
    const result = await syncMeetingToDeal('meeting-1');

    expect(state.assertLinkedResources).toHaveBeenCalledWith('meeting-owner', {
      leadId: 'foreign-lead',
      dealId: 'foreign-deal',
    });
    expect(result.success).toBe(false);
    expect(state.dealUpdate).not.toHaveBeenCalled();
    expect(state.leadActivityCreate).not.toHaveBeenCalled();
    expect(state.auditLogCreate).not.toHaveBeenCalled();
  });

  it('blocks completion side effects before changing meeting or linked CRM records', async () => {
    const result = await onMeetingCompleted('meeting-1');

    expect(state.assertLinkedResources).toHaveBeenCalledWith('meeting-owner', {
      leadId: 'foreign-lead',
      dealId: 'foreign-deal',
    });
    expect(result.success).toBe(false);
    expect(state.meetingUpdate).not.toHaveBeenCalled();
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.dealUpdate).not.toHaveBeenCalled();
    expect(state.leadActivityCreate).not.toHaveBeenCalled();
    expect(state.auditLogCreate).not.toHaveBeenCalled();
    expect(state.sendNotification).not.toHaveBeenCalled();
  });

  it('blocks cancellation side effects before changing meeting or linked CRM records', async () => {
    const result = await onMeetingCancelled('meeting-1', 'cancelled');

    expect(state.assertLinkedResources).toHaveBeenCalledWith('meeting-owner', {
      leadId: 'foreign-lead',
      dealId: 'foreign-deal',
    });
    expect(result.success).toBe(false);
    expect(state.meetingUpdate).not.toHaveBeenCalled();
    expect(state.leadUpdate).not.toHaveBeenCalled();
    expect(state.dealUpdate).not.toHaveBeenCalled();
    expect(state.leadActivityCreate).not.toHaveBeenCalled();
    expect(state.auditLogCreate).not.toHaveBeenCalled();
    expect(state.sendNotification).not.toHaveBeenCalled();
  });
});
