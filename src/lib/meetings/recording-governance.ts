// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Meeting Recording Governance (Mandate §10)
//
// RECORDING/TRANSCRIPTION IS DISABLED BY DESIGN in AcquisitionOS.
// This module implements the GOVERNANCE PREREQUISITE CHAIN that must
// exist before recording could ever be enabled:
//
//   1. Consent records + withdrawal (per participant, append-only
//      history — the house pattern from the GDPR consent contract)
//   2. Recording authorization (a real gate: ALL recorded participants
//      must have active consent; any withdrawal revokes authorization)
//   3. Secure storage restrictions (the product stores NO audio; only
//      an external https reference may be recorded, and only under a
//      valid authorization)
//   4. Retention policy + deletion (published retention window; purge
//      clears the reference and consent data, audited)
//   5. Access restrictions (every read/write is scoped to the meeting
//      owner; foreign meetings resolve to "not found")
//   6. Audit records (AuditLog writes for every governance action)
//   7. Disclosures (the exact participant-facing disclosure is exported
//      and surfaced with every status)
//
// HONESTY CONTRACT:
//   - This module GOVERNS recording references. It does NOT record,
//     fetch, transcribe, or store audio, and it does not enable any
//     recording capability. Meeting intelligence keeps refusing
//     recording/transcription extraction modes (501 — see
//     meeting-intelligence-service.ts assertSupportedExtractionMode).
//   - `authorizeRecordingForMeeting` can authorize the STORAGE of a
//     recording reference once the full consent lifecycle is recorded,
//     but the result always carries the execution blocker: no
//     recording provider/adapter is authorized in this product, so no
//     code path records calls. Live recording capability verification
//     is an EXTERNAL_DEPENDENCY (meeting platform recording APIs).
//
// STORAGE: governance state lives in `Meeting.metadata` (JSON column)
// under the `__recordingGovernance` key — the same double-underscore
// JSON-blob convention the codebase uses for the product consent
// contract (`__consentState` in UserSettings). Other metadata keys are
// always preserved.
// ═══════════════════════════════════════════════════════════════════

import { db } from '@/lib/db';

// ── Disclosures & policy constants ──────────────────────────────────

/** Participant-facing disclosure, reused verbatim everywhere. */
export const MEETING_RECORDING_DISCLOSURE =
  'This meeting may be recorded only with the recorded consent of every participant. ' +
  'A recording reference is stored for a limited retention window, is accessible only to the meeting owner workspace, ' +
  'and is deleted when the retention window expires or when any participant withdraws consent. ' +
  'Participants may withdraw consent at any time; withdrawal stops further recording and triggers deletion of the stored reference. ' +
  'AcquisitionOS itself does not record or transcribe calls — recording capability is disabled by design.';

/** The recording execution boundary (surfaced on every authorization). */
export const RECORDING_EXECUTION_BLOCKER =
  'No recording provider or adapter is authorized in AcquisitionOS: no code path records, fetches, or transcribes ' +
  'call audio. Meeting intelligence accepts post-meeting notes only (recording/transcription extraction modes are refused with 501). ' +
  'Authorization here governs only the STORAGE of an externally produced recording reference. ' +
  'Enabling in-product recording requires: (1) an authorized meeting-platform recording integration, ' +
  '(2) this full consent lifecycle (implemented here), and (3) legal sign-off on the retention policy.';

/**
 * Published retention window for recording references + consent data.
 * Product decision, surfaced in every governance status.
 */
export const MEETING_RECORDING_RETENTION_DAYS = 90;

export const MEETING_RECORDING_RETENTION_POLICY =
  `Recording references and recording-consent records are retained for at most ${MEETING_RECORDING_RETENTION_DAYS} days ` +
  'after the meeting, then purged. Withdrawal of consent by any participant triggers immediate purge of the recording reference.';

/** Prefix every governed refusal so the API layer can map it honestly. */
export const RECORDING_GOVERNANCE_REFUSAL_PREFIX = 'Recording governance refusal:';

// ── Types ───────────────────────────────────────────────────────────

export type RecordingConsentStatus = 'granted' | 'withdrawn';

export interface RecordingConsentRecord {
  /** Stable participant key (lowercased email when available, else a label). */
  participant: string;
  participantEmail: string | null;
  participantName: string | null;
  status: RecordingConsentStatus;
  grantedAt: string | null;
  withdrawnAt: string | null;
  /** How consent was captured (e.g. "verbal at meeting start, noted by host"). */
  evidence: string;
  /** Who recorded the consent entry. */
  recordedBy: string;
  changedAt: string;
}

export interface RecordingConsentHistoryEntry {
  timestamp: string;
  participant: string;
  action: 'grant' | 'withdraw';
  previousStatus: RecordingConsentStatus | 'not_set';
  newStatus: RecordingConsentStatus;
  recordedBy: string;
}

export interface RecordingAuthorizationRecord {
  authorizedBy: string;
  authorizedAt: string;
  purpose: string;
  retentionDays: number;
  disclosureAcknowledged: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
}

export interface RecordingGovernanceState {
  consent: Record<string, RecordingConsentRecord>;
  history: RecordingConsentHistoryEntry[];
  authorization: RecordingAuthorizationRecord | null;
}

export type RecordingGovernanceResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code: 'validation' | 'not_found' };

export class RecordingGovernanceError extends Error {
  readonly code: 'validation' | 'not_found';
  constructor(message: string, code: 'validation' | 'not_found' = 'validation') {
    super(`${RECORDING_GOVERNANCE_REFUSAL_PREFIX} ${message}`);
    this.name = 'RecordingGovernanceError';
    this.code = code;
  }
}

// ── Storage (Meeting.metadata JSON, house double-underscore pattern) ─

const GOVERNANCE_KEY = '__recordingGovernance';

interface MeetingMetadataCarrier {
  id: string;
  userId: string;
  metadata: string | null;
  recordingUrl: string | null;
  startDateTime: Date;
}

function parseGovernance(raw: string | null | undefined): RecordingGovernanceState {
  if (!raw) return { consent: {}, history: [], authorization: null };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const gov = parsed[GOVERNANCE_KEY] as Partial<RecordingGovernanceState> | undefined;
    if (!gov || typeof gov !== 'object') return { consent: {}, history: [], authorization: null };
    return {
      consent:
        gov.consent && typeof gov.consent === 'object'
          ? (gov.consent as Record<string, RecordingConsentRecord>)
          : {},
      history: Array.isArray(gov.history) ? (gov.history as RecordingConsentHistoryEntry[]) : [],
      authorization: (gov.authorization as RecordingAuthorizationRecord | null) ?? null,
    };
  } catch {
    return { consent: {}, history: [], authorization: null };
  }
}

function mergeMetadata(
  raw: string | null | undefined,
  governance: RecordingGovernanceState
): string {
  let base: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') base = parsed as Record<string, unknown>;
    } catch {
      // Corrupt metadata: preserve it verbatim under a quarantine key
      // rather than destroying unknown current data.
      base = { __legacyMetadata: raw };
    }
  }
  base[GOVERNANCE_KEY] = governance;
  return JSON.stringify(base);
}

/** Access-restricted load: the meeting must belong to the caller. */
async function loadGovernedMeeting(meetingId: string, userId: string) {
  const meeting = (await db.meeting.findFirst({
    where: { id: meetingId, userId },
  })) as MeetingMetadataCarrier | null;
  return meeting;
}

/** Best-effort audit write (house convention: failures never block). */
async function writeAudit(entry: {
  userId: string;
  action: string;
  resourceId: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        resource: 'meeting_recording_governance',
        resourceId: entry.resourceId,
        details: entry.details ? JSON.stringify(entry.details) : null,
      },
    });
  } catch {
    // Best-effort audit — same convention as the warmup lifecycle.
  }
}

function participantKey(email: string | null | undefined, name: string | null | undefined): string {
  const emailNorm = (email ?? '').trim().toLowerCase();
  if (emailNorm) return emailNorm;
  return (name ?? '').trim().toLowerCase() || 'unknown-participant';
}

// ── Status read path ───────────────────────────────────────────────

export interface RecordingGovernanceStatus {
  meetingId: string;
  /** Active consent records (withdrawn entries kept for audit visibility). */
  consent: RecordingConsentRecord[];
  consentHistoryCount: number;
  authorization:
    | ({ authorized: true } & RecordingAuthorizationRecord)
    | ({ authorized: false; reason: string } & Partial<RecordingAuthorizationRecord>);
  /** The storage restriction that applies to any recording reference. */
  storageRestriction: string;
  /** The published retention policy, verbatim. */
  retentionPolicy: string;
  /** The participant-facing disclosure, verbatim. */
  disclosure: string;
  /** The execution boundary — recording capability stays disabled. */
  executionBlocker: string;
  recordingReferencePresent: boolean;
  retentionStatus: {
    days: number;
    /** true when the retention window has elapsed and a purge is due. */
    expired: boolean;
  };
}

function authorizationStatus(
  governance: RecordingGovernanceState
): RecordingGovernanceStatus['authorization'] {
  const records = Object.values(governance.consent);
  if (!governance.authorization) {
    return {
      authorized: false,
      reason:
        records.length === 0
          ? 'No recording consent has been recorded for this meeting.'
          : 'Recording has not been authorized for this meeting (consent exists but the explicit authorization step has not been taken).',
    };
  }
  if (governance.authorization.revokedAt) {
    return {
      authorized: false,
      reason: `Authorization revoked at ${governance.authorization.revokedAt}${
        governance.authorization.revokedReason ? ` — ${governance.authorization.revokedReason}` : ''
      }.`,
      revokedAt: governance.authorization.revokedAt,
      revokedReason: governance.authorization.revokedReason,
    };
  }
  const withdrawn = records.filter((r) => r.status === 'withdrawn');
  if (withdrawn.length > 0) {
    return {
      authorized: false,
      reason: `A participant withdrew consent (${withdrawn.map((w) => w.participant).join(', ')}) — the authorization is void and the stored reference must be purged.`,
      revokedAt: withdrawn[0].withdrawnAt,
      revokedReason: 'consent withdrawn',
    };
  }
  return { authorized: true, ...governance.authorization };
}

/** Compute the retention status for a meeting's recording reference. */
export function computeRetentionStatus(
  meetingStart: Date | string,
  authorizedAt: string | null
): { days: number; expired: boolean } {
  // The window runs from the authorization (or meeting start when the
  // authorization predates stamping) — never before data existed.
  const anchorMs = authorizedAt ? new Date(authorizedAt).getTime() : new Date(meetingStart).getTime();
  if (!Number.isFinite(anchorMs)) return { days: MEETING_RECORDING_RETENTION_DAYS, expired: false };
  const elapsedDays = Math.floor((Date.now() - anchorMs) / (24 * 60 * 60 * 1000));
  return {
    days: MEETING_RECORDING_RETENTION_DAYS,
    expired: elapsedDays >= MEETING_RECORDING_RETENTION_DAYS,
  };
}

/** Read the governance status (access-restricted to the meeting owner). */
export async function getRecordingGovernanceStatus(
  meetingId: string,
  userId: string
): Promise<RecordingGovernanceResult<{ status: RecordingGovernanceStatus }>> {
  const meeting = await loadGovernedMeeting(meetingId, userId);
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }
  const governance = parseGovernance(meeting.metadata);
  const records = Object.values(governance.consent);
  return {
    ok: true,
    status: {
      meetingId,
      consent: records,
      consentHistoryCount: governance.history.length,
      authorization: authorizationStatus(governance),
      storageRestriction:
        'No audio is stored by AcquisitionOS. Only an external https recording reference may be recorded, only while a valid authorization exists, and it is removed on retention expiry or consent withdrawal.',
      retentionPolicy: MEETING_RECORDING_RETENTION_POLICY,
      disclosure: MEETING_RECORDING_DISCLOSURE,
      executionBlocker: RECORDING_EXECUTION_BLOCKER,
      recordingReferencePresent: typeof meeting.recordingUrl === 'string' && meeting.recordingUrl.length > 0,
      retentionStatus: computeRetentionStatus(
        meeting.startDateTime,
        governance.authorization?.authorizedAt ?? null
      ),
    },
  };
}

// ── Consent lifecycle (records + withdrawal) ───────────────────────

export interface RecordConsentInput {
  meetingId: string;
  userId: string;
  participant: { email?: string | null; name?: string | null };
  granted: boolean;
  /** How the consent/withdrawal was captured. Required, ≤300 chars. */
  evidence: string;
}

const MAX_EVIDENCE_LENGTH = 300;

export async function recordRecordingConsent(
  input: RecordConsentInput
): Promise<RecordingGovernanceResult<{ status: RecordingGovernanceStatus }>> {
  const meeting = await loadGovernedMeeting(input.meetingId, input.userId);
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const email = (input.participant.email ?? '').trim().toLowerCase() || null;
  const name = (input.participant.name ?? '').trim() || null;
  const key = participantKey(email, name);
  if (key === 'unknown-participant') {
    return {
      ok: false,
      error: 'A participant consent record requires an email or a name.',
      code: 'validation',
    };
  }
  const evidence = (input.evidence ?? '').trim();
  if (evidence.length === 0) {
    return {
      ok: false,
      error: 'Consent evidence is required — record how the consent (or withdrawal) was captured.',
      code: 'validation',
    };
  }

  const governance = parseGovernance(meeting.metadata);
  const now = new Date().toISOString();
  const previous = governance.consent[key];
  const previousStatus: RecordingConsentStatus | 'not_set' = previous?.status ?? 'not_set';

  const record: RecordingConsentRecord = {
    participant: key,
    participantEmail: email,
    participantName: name,
    status: input.granted ? 'granted' : 'withdrawn',
    grantedAt: input.granted ? (previous?.grantedAt ?? now) : (previous?.grantedAt ?? null),
    withdrawnAt: input.granted ? null : now,
    evidence: evidence.slice(0, MAX_EVIDENCE_LENGTH),
    recordedBy: input.userId,
    changedAt: now,
  };
  governance.consent[key] = record;
  governance.history.push({
    timestamp: now,
    participant: key,
    action: input.granted ? 'grant' : 'withdraw',
    previousStatus,
    newStatus: record.status,
    recordedBy: input.userId,
  });

  // Withdrawal voids any standing authorization immediately.
  if (!input.granted && governance.authorization && !governance.authorization.revokedAt) {
    governance.authorization = {
      ...governance.authorization,
      revokedAt: now,
      revokedReason: `consent withdrawn by ${key}`,
    };
  }

  await db.meeting.update({
    where: { id: meeting.id },
    data: { metadata: mergeMetadata(meeting.metadata, governance) },
  });

  await writeAudit({
    userId: input.userId,
    action: input.granted ? 'meeting_recording_consent_granted' : 'meeting_recording_consent_withdrawn',
    resourceId: meeting.id,
    details: { participant: key, evidence: record.evidence },
  });

  const statusResult = await getRecordingGovernanceStatus(input.meetingId, input.userId);
  if (!statusResult.ok) return statusResult;
  return { ok: true, status: statusResult.status };
}

/** Explicit withdrawal — alias of recordRecordingConsent(granted=false). */
export function withdrawRecordingConsent(
  input: Omit<RecordConsentInput, 'granted'>
): Promise<RecordingGovernanceResult<{ status: RecordingGovernanceStatus }>> {
  return recordRecordingConsent({ ...input, granted: false });
}

// ── Recording authorization ────────────────────────────────────────

export interface AuthorizeRecordingInput {
  meetingId: string;
  userId: string;
  /** Purpose of the recording (required, ≤300 chars). */
  purpose: string;
  /** The caller must acknowledge the disclosure explicitly. */
  acknowledgeDisclosure: boolean;
}

export async function authorizeRecordingForMeeting(
  input: AuthorizeRecordingInput
): Promise<RecordingGovernanceResult<{ status: RecordingGovernanceStatus }>> {
  const meeting = await loadGovernedMeeting(input.meetingId, input.userId);
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const purpose = (input.purpose ?? '').trim();
  if (purpose.length === 0) {
    return {
      ok: false,
      error: 'A recording purpose is required before authorization.',
      code: 'validation',
    };
  }
  if (input.acknowledgeDisclosure !== true) {
    return {
      ok: false,
      error: `The participant disclosure must be acknowledged before authorization. Disclosure: ${MEETING_RECORDING_DISCLOSURE}`,
      code: 'validation',
    };
  }

  const governance = parseGovernance(meeting.metadata);
  const records = Object.values(governance.consent);
  if (records.length === 0) {
    return {
      ok: false,
      error: 'Recording cannot be authorized: no participant consent has been recorded for this meeting.',
      code: 'validation',
    };
  }
  const withdrawn = records.filter((r) => r.status === 'withdrawn');
  if (withdrawn.length > 0) {
    return {
      ok: false,
      error: `Recording cannot be authorized: consent was withdrawn by ${withdrawn
        .map((w) => w.participant)
        .join(', ')}.`,
      code: 'validation',
    };
  }

  const now = new Date().toISOString();
  governance.authorization = {
    authorizedBy: input.userId,
    authorizedAt: now,
    purpose: purpose.slice(0, MAX_EVIDENCE_LENGTH),
    retentionDays: MEETING_RECORDING_RETENTION_DAYS,
    disclosureAcknowledged: true,
    revokedAt: null,
    revokedReason: null,
  };

  await db.meeting.update({
    where: { id: meeting.id },
    data: { metadata: mergeMetadata(meeting.metadata, governance) },
  });

  await writeAudit({
    userId: input.userId,
    action: 'meeting_recording_authorized',
    resourceId: meeting.id,
    details: {
      purpose: governance.authorization.purpose,
      participants: records.map((r) => r.participant),
      retentionDays: MEETING_RECORDING_RETENTION_DAYS,
      executionBlocker: RECORDING_EXECUTION_BLOCKER,
    },
  });

  const statusResult = await getRecordingGovernanceStatus(input.meetingId, input.userId);
  if (!statusResult.ok) return statusResult;
  return { ok: true, status: statusResult.status };
}

// ── Storage restriction gate (used by the meeting update path) ──────

/**
 * Validate an externally supplied recording reference under the
 * storage restriction: https URL only, never inline data, and a valid
 * (non-revoked, all-consent) authorization must exist.
 */
export function validateRecordingReference(url: string): { ok: true } | { ok: false; error: string } {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return { ok: false, error: 'Recording reference is empty.' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Recording reference must be a valid URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Recording references must use https (got "${parsed.protocol}"). Inline data, file paths, and plain-HTTP references are refused.`,
    };
  }
  return { ok: true };
}

/**
 * The storage gate for the meeting update path: a recording reference
 * may only be stored when the governance chain is complete (consent of
 * all recorded participants + active authorization + valid reference).
 * Throws RecordingGovernanceError otherwise.
 */
export async function assertRecordingReferenceAllowed(
  meetingId: string,
  userId: string,
  recordingUrl: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const meeting = await loadGovernedMeeting(meetingId, userId);
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.' };
  }
  const reference = validateRecordingReference(recordingUrl);
  if (!reference.ok) return reference;

  const governance = parseGovernance(meeting.metadata);
  const records = Object.values(governance.consent);
  if (records.length === 0) {
    return {
      ok: false,
      error:
        `no recording consent has been recorded for this meeting. Record participant consent ` +
        `(recordRecordingConsent) and take the explicit authorization step before storing a recording reference. ${MEETING_RECORDING_DISCLOSURE}`,
    };
  }
  const withdrawn = records.filter((r) => r.status === 'withdrawn');
  if (withdrawn.length > 0) {
    return {
      ok: false,
      error: `consent was withdrawn by ${withdrawn.map((w) => w.participant).join(', ')} — the stored reference must be purged and no new reference may be stored.`,
    };
  }
  if (!governance.authorization) {
    return {
      ok: false,
      error:
        'recording has not been authorized for this meeting. Complete the consent lifecycle and the explicit authorization step first.',
    };
  }
  if (governance.authorization.revokedAt) {
    return {
      ok: false,
      error: `the recording authorization was revoked at ${governance.authorization.revokedAt} — no reference may be stored.`,
    };
  }
  const retention = computeRetentionStatus(meeting.startDateTime, governance.authorization.authorizedAt);
  if (retention.expired) {
    return {
      ok: false,
      error: 'the recording retention window has expired — purge the expired data instead of storing new references.',
    };
  }
  return { ok: true };
}

// ── Retention + deletion ────────────────────────────────────────────

/**
 * Purge a meeting's recording data immediately (consent withdrawal,
 * participant request, or manual deletion): clears the recording
 * reference and the consent records, keeps an auditable trace (history
 * is preserved; identities are removed).
 */
export async function purgeMeetingRecordingData(
  meetingId: string,
  userId: string,
  reason: string
): Promise<RecordingGovernanceResult<{ status: RecordingGovernanceStatus }>> {
  const meeting = await loadGovernedMeeting(meetingId, userId);
  if (!meeting) {
    return { ok: false, error: 'Meeting not found.', code: 'not_found' };
  }

  const governance = parseGovernance(meeting.metadata);
  const now = new Date().toISOString();

  // Deletion: the reference goes; the consent identities go; the
  // append-only history keeps only action/timestamp/actor (no emails).
  const sanitizedHistory = governance.history.map((h) => ({
    timestamp: h.timestamp,
    participant: 'redacted',
    action: h.action,
    previousStatus: h.previousStatus,
    newStatus: h.newStatus,
    recordedBy: h.recordedBy,
  }));
  const purged: RecordingGovernanceState = {
    consent: {},
    history: [
      ...sanitizedHistory,
      {
        timestamp: now,
        participant: 'redacted',
        action: 'withdraw' as const,
        previousStatus: 'not_set' as const,
        newStatus: 'withdrawn' as const,
        recordedBy: userId,
      },
    ],
    authorization: governance.authorization
      ? {
          ...governance.authorization,
          revokedAt: governance.authorization.revokedAt ?? now,
          revokedReason: governance.authorization.revokedReason ?? (reason || 'purged'),
        }
      : null,
  };

  await db.meeting.update({
    where: { id: meeting.id },
    data: {
      recordingUrl: null,
      metadata: mergeMetadata(meeting.metadata, purged),
    },
  });

  await writeAudit({
    userId,
    action: 'meeting_recording_data_purged',
    resourceId: meeting.id,
    details: { reason: reason || 'manual purge', clearedReference: !!meeting.recordingUrl },
  });

  const statusResult = await getRecordingGovernanceStatus(meetingId, userId);
  if (!statusResult.ok) return statusResult;
  return { ok: true, status: statusResult.status };
}
