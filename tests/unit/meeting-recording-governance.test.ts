// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Meeting Recording Governance (Mandate §10)
//
// Covers the governance prerequisite chain for the DISABLED
// recording/transcription feature:
//   - status read path (disclosure, execution blocker, retention policy)
//   - consent lifecycle: grant, withdrawal, validation, append-only
//     history, audit records
//   - authorization gate: consent required, withdrawal blocks, purpose +
//     disclosure acknowledgement required
//   - storage restrictions: https-only references, no inline data,
//     authorization + non-expired retention required
//   - retention + deletion: purge clears the reference and consent
//     identities, keeps a redacted audit trail
//   - access restrictions: foreign meetings are "not found"
//   - the meeting update path gates recordingUrl writes through the
//     governance chain (409-ready governed refusal)
//
// Fully mocked db — zero real network, zero real recording (the product
// records nothing by design).
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  meetingFindFirst: vi.fn(),
  meetingUpdate: vi.fn(),
  auditLogCreate: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    meeting: {
      findFirst: state.meetingFindFirst,
      update: state.meetingUpdate,
    },
    auditLog: {
      create: state.auditLogCreate,
    },
    user: {
      findUnique: state.userFindUnique,
    },
  },
}));

// The orchestration service pulls in calendar/email/reminder modules at
// import time; none of them run in these tests (no calendarEventId, no
// lead, no changed notification fields) — mock them to keep imports light.
vi.mock('@/lib/meetings/meeting-email', () => ({
  sendMeetingConfirmationToClient: vi.fn(),
  sendMeetingUpdateToClient: vi.fn(),
  sendMeetingCancellationToClient: vi.fn(),
  sendMeetingReminderToClient: vi.fn(),
  sendMeetingNotificationToUser: vi.fn(),
}));
vi.mock('@/lib/meetings/meeting-reminders', () => ({
  createMeetingReminders: vi.fn(),
  cancelMeetingReminders: vi.fn(),
  rescheduleMeetingReminders: vi.fn(),
}));
vi.mock('@/lib/meeting/crm-sync', () => ({
  validateStageTransition: vi.fn(),
  updateDealAfterMeeting: vi.fn(),
}));
vi.mock('@/lib/google-oauth', () => ({
  getValidCalendarAccessToken: vi.fn(),
}));

import {
  MEETING_RECORDING_DISCLOSURE,
  RECORDING_EXECUTION_BLOCKER,
  RECORDING_GOVERNANCE_REFUSAL_PREFIX,
  MEETING_RECORDING_RETENTION_DAYS,
  MEETING_RECORDING_RETENTION_POLICY,
  RecordingGovernanceError,
  getRecordingGovernanceStatus,
  recordRecordingConsent,
  withdrawRecordingConsent,
  authorizeRecordingForMeeting,
  assertRecordingReferenceAllowed,
  validateRecordingReference,
  purgeMeetingRecordingData,
  computeRetentionStatus,
} from '@/lib/meetings/recording-governance';
import { updateMeeting } from '@/lib/meeting-orchestration-service';

// ── Fixtures ─────────────────────────────────────────────────────────

const USER = 'user-1';
const FOREIGN = 'user-2';

function baseMeeting(overrides: Record<string, unknown> = {}) {
  return {
    id: 'meeting-1',
    userId: USER,
    leadId: null,
    dealId: null,
    calendarEventId: null,
    title: 'Discovery call',
    meetingUrl: null,
    startDateTime: new Date('2026-01-10T10:00:00Z'),
    endDateTime: new Date('2026-01-10T10:30:00Z'),
    status: 'scheduled',
    metadata: null,
    recordingUrl: null,
    attendees: '[]',
    reminders: '[]',
    followUpActions: null,
    notes: null,
    ...overrides,
  };
}

/** Governance state as stored under the __recordingGovernance key. */
function governanceMetadata(governance: Record<string, unknown>) {
  return JSON.stringify({ __recordingGovernance: governance });
}

function consentRecord(participant: string, overrides: Record<string, unknown> = {}) {
  return {
    participant,
    participantEmail: participant,
    participantName: null,
    status: 'granted',
    grantedAt: new Date().toISOString(),
    withdrawnAt: null,
    evidence: 'verbal at meeting start, noted by host',
    recordedBy: USER,
    changedAt: new Date().toISOString(),
    ...overrides,
  };
}

function authorizedGovernance(overrides: Record<string, unknown> = {}) {
  return {
    consent: {
      'client@example.com': consentRecord('client@example.com'),
    },
    history: [
      {
        timestamp: new Date().toISOString(),
        participant: 'client@example.com',
        action: 'grant',
        previousStatus: 'not_set',
        newStatus: 'granted',
        recordedBy: USER,
      },
    ],
    authorization: {
      authorizedBy: USER,
      authorizedAt: new Date().toISOString(),
      purpose: 'Follow-up accuracy for the proposal',
      retentionDays: MEETING_RECORDING_RETENTION_DAYS,
      disclosureAcknowledged: true,
      revokedAt: null,
      revokedReason: null,
    },
    ...overrides,
  };
}

/** Mutable meeting state the service sees across multi-step governance flows. */
let meetingState: Record<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  state.auditLogCreate.mockResolvedValue({});
  state.userFindUnique.mockResolvedValue(null);
  meetingState = baseMeeting();
  state.meetingFindFirst.mockImplementation(async () => meetingState);
  state.meetingUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    meetingState = { ...meetingState, ...data };
    return meetingState;
  });
});

// ── Status read path + disclosures ──────────────────────────────────

describe('getRecordingGovernanceStatus — the honest status read', () => {
  it('surfaces the disclosure, the execution blocker and the retention policy on every result', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await getRecordingGovernanceStatus('meeting-1', USER);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.disclosure).toBe(MEETING_RECORDING_DISCLOSURE);
    expect(result.status.executionBlocker).toBe(RECORDING_EXECUTION_BLOCKER);
    expect(result.status.retentionPolicy).toBe(MEETING_RECORDING_RETENTION_POLICY);
    expect(result.status.recordingReferencePresent).toBe(false);
    expect(result.status.authorization.authorized).toBe(false);
  });

  it('reports no consent recorded as the reason when nothing exists', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await getRecordingGovernanceStatus('meeting-1', USER);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.authorization).toMatchObject({
      authorized: false,
      reason: expect.stringContaining('No recording consent has been recorded'),
    });
  });

  it('access restriction: a foreign meeting is not found (no existence leak)', async () => {
    state.meetingFindFirst.mockImplementation(async ({ where }: { where: { id: string; userId: string } }) =>
      where.userId === USER ? baseMeeting() : null
    );

    const result = await getRecordingGovernanceStatus('meeting-1', FOREIGN);

    expect(result).toEqual({ ok: false, error: 'Meeting not found.', code: 'not_found' });
  });
});

// ── Consent lifecycle ───────────────────────────────────────────────

describe('recordRecordingConsent — consent records + withdrawal', () => {
  it('refuses a consent record without an identifying participant', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await recordRecordingConsent({
      meetingId: 'meeting-1',
      userId: USER,
      participant: {},
      granted: true,
      evidence: 'verbal consent at meeting start',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('requires an email or a name');
    expect(state.meetingUpdate).not.toHaveBeenCalled();
  });

  it('refuses consent without recorded evidence of how it was captured', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await recordRecordingConsent({
      meetingId: 'meeting-1',
      userId: USER,
      participant: { email: 'client@example.com' },
      granted: true,
      evidence: '   ',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('Consent evidence is required');
    expect(state.meetingUpdate).not.toHaveBeenCalled();
  });

  it('records a grant in the metadata JSON and writes an audit entry', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await recordRecordingConsent({
      meetingId: 'meeting-1',
      userId: USER,
      participant: { email: 'Client@Example.com' },
      granted: true,
      evidence: 'verbal consent at meeting start',
    });

    expect(result.ok).toBe(true);
    expect(state.meetingUpdate).toHaveBeenCalledTimes(1);
    const updateArg = state.meetingUpdate.mock.calls[0][0];
    const stored = JSON.parse(updateArg.data.metadata);
    expect(stored.__recordingGovernance.consent['client@example.com']).toMatchObject({
      status: 'granted',
      recordedBy: USER,
    });
    expect(stored.__recordingGovernance.history).toHaveLength(1);
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'meeting_recording_consent_granted' }),
      })
    );
  });

  it('withdrawal voids a standing authorization immediately and is audited', async () => {
    meetingState = baseMeeting({ metadata: governanceMetadata(authorizedGovernance()) });

    const result = await withdrawRecordingConsent({
      meetingId: 'meeting-1',
      userId: USER,
      participant: { email: 'client@example.com' },
      evidence: 'emailed withdrawal request',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The authorization is void through the status read.
    expect(result.status.authorization.authorized).toBe(false);
    expect((result.status.authorization as { reason?: string }).reason).toContain('consent withdrawn');
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'meeting_recording_consent_withdrawn' }),
      })
    );
  });

  it('re-granting after withdrawal restores an active consent record (fresh history entry)', async () => {
    meetingState = baseMeeting({
      metadata: governanceMetadata({
        consent: {
          'client@example.com': consentRecord('client@example.com', {
            status: 'withdrawn',
            withdrawnAt: '2026-01-11T09:00:00.000Z',
          }),
        },
        history: [],
        authorization: null,
      }),
    });

    const result = await recordRecordingConsent({
      meetingId: 'meeting-1',
      userId: USER,
      participant: { email: 'client@example.com' },
      granted: true,
      evidence: 're-confirmed by email',
    });

    expect(result.ok).toBe(true);
    const updateArg = state.meetingUpdate.mock.calls[0][0];
    const stored = JSON.parse(updateArg.data.metadata);
    expect(stored.__recordingGovernance.consent['client@example.com'].status).toBe('granted');
    expect(stored.__recordingGovernance.history).toHaveLength(1);
    expect(stored.__recordingGovernance.history[0].previousStatus).toBe('withdrawn');
  });
});

// ── Authorization gate ──────────────────────────────────────────────

describe('authorizeRecordingForMeeting — the authorization gate', () => {
  it('refuses authorization with no consent records', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await authorizeRecordingForMeeting({
      meetingId: 'meeting-1',
      userId: USER,
      purpose: 'Follow-up accuracy',
      acknowledgeDisclosure: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('no participant consent has been recorded');
    expect(state.meetingUpdate).not.toHaveBeenCalled();
  });

  it('refuses authorization when any participant withdrew', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({
        metadata: governanceMetadata({
          consent: {
            'client@example.com': consentRecord('client@example.com', {
              status: 'withdrawn',
              withdrawnAt: '2026-01-11T09:00:00.000Z',
            }),
          },
          history: [],
          authorization: null,
        }),
      })
    );

    const result = await authorizeRecordingForMeeting({
      meetingId: 'meeting-1',
      userId: USER,
      purpose: 'Follow-up accuracy',
      acknowledgeDisclosure: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('consent was withdrawn by client@example.com');
  });

  it('requires an explicit purpose and disclosure acknowledgement', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({
        metadata: governanceMetadata({
          consent: { 'client@example.com': consentRecord('client@example.com') },
          history: [],
          authorization: null,
        }),
      })
    );

    const noPurpose = await authorizeRecordingForMeeting({
      meetingId: 'meeting-1',
      userId: USER,
      purpose: '  ',
      acknowledgeDisclosure: true,
    });
    expect(noPurpose.ok).toBe(false);
    if (!noPurpose.ok) expect(noPurpose.error).toContain('recording purpose is required');

    const noAck = await authorizeRecordingForMeeting({
      meetingId: 'meeting-1',
      userId: USER,
      purpose: 'Follow-up accuracy',
      acknowledgeDisclosure: false,
    });
    expect(noAck.ok).toBe(false);
    if (!noAck.ok) expect(noAck.error).toContain('disclosure must be acknowledged');
    expect(state.meetingUpdate).not.toHaveBeenCalled();
  });

  it('authorizes when the full consent lifecycle is recorded, and surfaces the execution blocker honestly', async () => {
    meetingState = baseMeeting({
      metadata: governanceMetadata({
        consent: { 'client@example.com': consentRecord('client@example.com') },
        history: [],
        authorization: null,
      }),
    });

    const result = await authorizeRecordingForMeeting({
      meetingId: 'meeting-1',
      userId: USER,
      purpose: 'Follow-up accuracy for the proposal',
      acknowledgeDisclosure: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.status.authorization.authorized).toBe(true);
    // HONESTY: authorization governs storage only — the capability stays disabled.
    expect(result.status.executionBlocker).toBe(RECORDING_EXECUTION_BLOCKER);
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'meeting_recording_authorized' }),
      })
    );
  });
});

// ── Storage restrictions ────────────────────────────────────────────

describe('storage restrictions on recording references', () => {
  it('validateRecordingReference refuses non-https and non-URL references', () => {
    expect(validateRecordingReference('http://recordings.example.com/call.mp4').ok).toBe(false);
    expect(validateRecordingReference('data:audio/mp3;base64,AAAA').ok).toBe(false);
    expect(validateRecordingReference('file:///tmp/call.wav').ok).toBe(false);
    expect(validateRecordingReference('not a url').ok).toBe(false);
    expect(validateRecordingReference('').ok).toBe(false);
    expect(validateRecordingReference('https://recordings.example.com/call.mp4').ok).toBe(true);
  });

  it('assertRecordingReferenceAllowed refuses with no consent recorded (governed reason)', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'https://recordings.example.com/call.mp4'
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('no recording consent has been recorded');
    expect(result.error).toContain(MEETING_RECORDING_DISCLOSURE.slice(0, 40));
  });

  it('refuses a plain-HTTP reference even with the full governance chain', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({ metadata: governanceMetadata(authorizedGovernance()) })
    );

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'http://recordings.example.com/call.mp4'
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('must use https');
  });

  it('refuses when consent exists but authorization was never taken', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({
        metadata: governanceMetadata({
          consent: { 'client@example.com': consentRecord('client@example.com') },
          history: [],
          authorization: null,
        }),
      })
    );

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'https://recordings.example.com/call.mp4'
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('recording has not been authorized');
  });

  it('refuses after withdrawal even if an old authorization exists', async () => {
    const gov = authorizedGovernance();
    gov.consent['client@example.com'] = consentRecord('client@example.com', {
      status: 'withdrawn',
      withdrawnAt: '2026-01-11T09:00:00.000Z',
    });
    state.meetingFindFirst.mockResolvedValue(baseMeeting({ metadata: governanceMetadata(gov) }));

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'https://recordings.example.com/call.mp4'
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('consent was withdrawn');
  });

  it('refuses when the retention window has expired', async () => {
    const gov = authorizedGovernance();
    gov.authorization.authorizedAt = new Date(
      Date.now() - (MEETING_RECORDING_RETENTION_DAYS + 5) * 24 * 60 * 60 * 1000
    ).toISOString();
    state.meetingFindFirst.mockResolvedValue(baseMeeting({ metadata: governanceMetadata(gov) }));

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'https://recordings.example.com/call.mp4'
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('retention window has expired');
  });

  it('allows an https reference when the full governance chain is complete', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({ metadata: governanceMetadata(authorizedGovernance()) })
    );

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      USER,
      'https://recordings.example.com/call.mp4'
    );

    expect(result).toEqual({ ok: true });
  });

  it('access restriction: a foreign meeting is not found', async () => {
    state.meetingFindFirst.mockImplementation(async ({ where }: { where: { userId: string } }) =>
      where.userId === USER ? baseMeeting() : null
    );

    const result = await assertRecordingReferenceAllowed(
      'meeting-1',
      FOREIGN,
      'https://recordings.example.com/call.mp4'
    );

    expect(result).toEqual({ ok: false, error: 'Meeting not found.' });
  });
});

// ── Retention + deletion ────────────────────────────────────────────

describe('retention + deletion', () => {
  it('computeRetentionStatus reports expiry after the published window', () => {
    const fresh = computeRetentionStatus(new Date(), new Date().toISOString());
    expect(fresh.expired).toBe(false);
    const old = computeRetentionStatus(
      new Date(),
      new Date(Date.now() - (MEETING_RECORDING_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000).toISOString()
    );
    expect(old.expired).toBe(true);
  });

  it('purge clears the recording reference and consent identities, keeps a redacted trail, and audits', async () => {
    meetingState = baseMeeting({
      recordingUrl: 'https://recordings.example.com/call.mp4',
      metadata: governanceMetadata(authorizedGovernance()),
    });

    const result = await purgeMeetingRecordingData('meeting-1', USER, 'participant request');

    expect(result.ok).toBe(true);
    const updateArg = state.meetingUpdate.mock.calls[0][0];
    expect(updateArg.data.recordingUrl).toBeNull();
    const stored = JSON.parse(updateArg.data.metadata);
    expect(Object.keys(stored.__recordingGovernance.consent)).toHaveLength(0);
    // Identities redacted in the kept history; no participant emails remain.
    const history = JSON.stringify(stored.__recordingGovernance.history);
    expect(history).not.toContain('client@example.com');
    expect(stored.__recordingGovernance.history.length).toBeGreaterThan(0);
    expect(state.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'meeting_recording_data_purged' }),
      })
    );
  });

  it('purge refuses for a foreign meeting', async () => {
    state.meetingFindFirst.mockResolvedValue(null);

    const result = await purgeMeetingRecordingData('meeting-1', FOREIGN, 'x');

    expect(result).toEqual({ ok: false, error: 'Meeting not found.', code: 'not_found' });
  });
});

// ── Meeting update path integration (the gate is real) ─────────────

describe('updateMeeting gates recordingUrl writes through governance', () => {
  it('throws the governed refusal and writes nothing when no consent exists', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    await expect(
      updateMeeting(USER, 'meeting-1', { recordingUrl: 'https://recordings.example.com/call.mp4' })
    ).rejects.toThrow(RecordingGovernanceError);

    const thrown = await updateMeeting(USER, 'meeting-1', {
      recordingUrl: 'https://recordings.example.com/call.mp4',
    }).catch((e: unknown) => e);
    const thrownMessage = thrown instanceof Error ? thrown.message : String(thrown);
    expect(thrownMessage.startsWith(RECORDING_GOVERNANCE_REFUSAL_PREFIX)).toBe(true);
    expect(thrownMessage).toContain('no recording consent has been recorded');
    expect(state.meetingUpdate).not.toHaveBeenCalled();
  });

  it('stores the reference only when the full governance chain is recorded', async () => {
    state.meetingFindFirst.mockResolvedValue(
      baseMeeting({ metadata: governanceMetadata(authorizedGovernance()) })
    );

    await updateMeeting(USER, 'meeting-1', {
      recordingUrl: 'https://recordings.example.com/call.mp4',
    });

    expect(state.meetingUpdate).toHaveBeenCalledTimes(1);
    const updateArg = state.meetingUpdate.mock.calls[0][0];
    expect(updateArg.data.recordingUrl).toBe('https://recordings.example.com/call.mp4');
  });

  it('non-recording updates are unaffected by the gate', async () => {
    state.meetingFindFirst.mockResolvedValue(baseMeeting());

    await updateMeeting(USER, 'meeting-1', { title: 'Renamed call', notes: 'updated' });

    expect(state.meetingUpdate).toHaveBeenCalledTimes(1);
    const updateArg = state.meetingUpdate.mock.calls[0][0];
    expect(updateArg.data.recordingUrl).toBeUndefined();
    expect(updateArg.data.title).toBe('Renamed call');
  });
});
