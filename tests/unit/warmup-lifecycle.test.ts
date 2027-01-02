// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Warmup Mailbox Lifecycle (NEW-02, #226)
// Covers: the full state-machine legality matrix (every legal
// transition permitted, every illegal one rejected with a validation
// error naming the allowed transitions), createMailbox validation +
// uniqueness + the DDL role matrix, startEvaluation (registry +
// config creation), the ALWAYS-refusing authorization gate,
// provisionMailbox's honest blocker refusal, ramp schedule caps,
// over-cap refusal without counting, 3-failure auto-pause, gated
// recovery, bounded ramp advance → active, stop terminality, the
// honest overview, performWarmupExchange's WarmupNotAuthorizedError,
// and every audit event.
// Fully mocked db — zero real network, zero real sends.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    organization: { findUnique: vi.fn() },
    orgMember: { findFirst: vi.fn() },
    warmupMailbox: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    warmupProviderConfig: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    auditLog: { create: vi.fn() },
  },
}));

import {
  WARMUP_STATUS_TRANSITIONS,
  WARMUP_MAILBOX_STATUSES,
  canTransitionWarmupStatus,
  DEFAULT_RAMP_SCHEDULE,
  AUTO_PAUSE_REASON,
  ACTIVATION_BLOCKER,
  createMailbox,
  updateMailbox,
  startEvaluation,
  authorizeProvider,
  provisionMailbox,
  beginWarming,
  recordWarmupExchange,
  recoverMailbox,
  pauseMailbox,
  resumeMailbox,
  stopMailbox,
  advanceRampStage,
  getWarmupOverview,
  resetDailyCounters,
  WARMUP_EVALUATION_CRITERIA,
} from '@/lib/email/warmup/warmup-lifecycle-service';
import {
  ACTIVATION_BLOCKER as REGISTRY_BLOCKER,
  WarmupNotAuthorizedError,
  getWarmupProvider,
  listWarmupProviders,
} from '@/lib/email/warmup/warmup-provider-registry';
import { db } from '@/lib/db';

const mockDb = db as any;

const now = new Date('2026-01-01T00:00:00Z');
const user = { id: 'user-1', orgId: null };

const baseMailbox = (overrides: Record<string, unknown> = {}) => ({
  id: 'mbx-1',
  userId: 'user-1',
  orgId: null,
  emailAddress: 'founder@example.com',
  displayName: null,
  providerKey: null,
  status: 'not_configured',
  rampStage: 0,
  dailyVolumeCap: 0,
  sentToday: 0,
  lastActivityAt: null,
  consecutiveFailures: 0,
  pauseReason: null,
  createdBy: 'user-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const baseConfig = (overrides: Record<string, unknown> = {}) => ({
  id: 'cfg-1',
  userId: 'user-1',
  orgId: null,
  providerKey: 'warmup-inbox-saas',
  status: 'evaluation',
  evaluationNotes: null,
  config: '{}',
  createdBy: 'user-1',
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

/** Mutable state the service sees across a multi-step lifecycle. */
let mailboxState: Record<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  mailboxState = baseMailbox();
  mockDb.warmupMailbox.findFirst.mockImplementation(async () => mailboxState);
  mockDb.warmupMailbox.findMany.mockResolvedValue([]);
  mockDb.warmupMailbox.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
    mailboxState = { ...mailboxState, ...data };
    return mailboxState;
  });
  mockDb.warmupMailbox.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseMailbox(),
    ...data,
  }));
  mockDb.warmupMailbox.updateMany.mockResolvedValue({ count: 0 });
  mockDb.warmupProviderConfig.findFirst.mockResolvedValue(null);
  mockDb.warmupProviderConfig.findMany.mockResolvedValue([]);
  mockDb.warmupProviderConfig.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseConfig(),
    ...data,
  }));
  mockDb.warmupProviderConfig.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...baseConfig(),
    ...data,
  }));
  mockDb.auditLog.create.mockResolvedValue({});
});

// Helper: drive the happy lifecycle up to a given status.
async function mailboxInStatus(status: string, overrides: Record<string, unknown> = {}) {
  mailboxState = baseMailbox({
    status,
    providerKey: status === 'not_configured' ? null : 'warmup-inbox-saas',
    ...overrides,
  });
  return mailboxState;
}

describe('state machine legality (NEW-02 requirement)', () => {
  it('exports the governed transition map with stop as terminal', () => {
    expect(WARMUP_STATUS_TRANSITIONS.not_configured).toEqual(['evaluation', 'stopped']);
    expect(WARMUP_STATUS_TRANSITIONS.evaluation).toEqual(['provisioned', 'not_configured', 'stopped']);
    expect(WARMUP_STATUS_TRANSITIONS.provisioned).toEqual(['warming', 'stopped', 'failed']);
    expect(WARMUP_STATUS_TRANSITIONS.warming).toEqual(['active', 'paused', 'failed', 'stopped']);
    expect(WARMUP_STATUS_TRANSITIONS.active).toEqual(['paused', 'stopped', 'failed']);
    expect(WARMUP_STATUS_TRANSITIONS.paused).toEqual(['active', 'stopped']);
    expect(WARMUP_STATUS_TRANSITIONS.failed).toEqual(['warming', 'stopped']);
    expect(WARMUP_STATUS_TRANSITIONS.stopped).toEqual([]);
  });

  it('EVERY legal transition passes canTransitionWarmupStatus; every illegal one fails', () => {
    let legalCount = 0;
    for (const from of WARMUP_MAILBOX_STATUSES) {
      const allowed = WARMUP_STATUS_TRANSITIONS[from];
      for (const to of WARMUP_MAILBOX_STATUSES) {
        const isLegal = allowed.includes(to);
        expect(canTransitionWarmupStatus(from, to)).toBe(isLegal);
        if (isLegal) legalCount += 1;
      }
      // unknown statuses are never transitionable
      expect(canTransitionWarmupStatus(from, 'nonsense')).toBe(false);
    }
    expect(legalCount).toBe(19); // 2+3+3+4+3+2+2+0
    expect(canTransitionWarmupStatus('nonsense', 'warming')).toBe(false);
  });

  it('every legal transition is drivable through the service functions', async () => {
    // not_configured→evaluation
    await mailboxInStatus('not_configured');
    let res = await startEvaluation({ user, mailboxId: 'mbx-1', providerKey: 'warmup-inbox-saas' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('evaluation');
    // not_configured→stopped
    await mailboxInStatus('not_configured');
    res = await stopMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('stopped');
    // provisioned→warming
    await mailboxInStatus('provisioned');
    res = await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    // provisioned→stopped / warming→stopped / active→stopped / paused→stopped / failed→stopped
    for (const from of ['provisioned', 'warming', 'active', 'paused', 'failed'] as const) {
      await mailboxInStatus(from);
      res = await stopMailbox({ user, mailboxId: 'mbx-1' });
      expect(res.ok, `stop from ${from}`).toBe(true);
      expect(mailboxState.status).toBe('stopped');
    }
    // warming→paused
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5 });
    res = await pauseMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('paused');
    // active→paused
    await mailboxInStatus('active', { rampStage: 4, dailyVolumeCap: 40 });
    res = await pauseMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('paused');
    // paused→warming (schedule incomplete) and paused→active (completed)
    await mailboxInStatus('paused', { rampStage: 2, dailyVolumeCap: 10 });
    res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    await mailboxInStatus('paused', { rampStage: 4, dailyVolumeCap: 40 });
    res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('active');
    // warming→active via ramp completion
    await mailboxInStatus('warming', { rampStage: 4, dailyVolumeCap: 40 });
    res = await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('active');
    // failed→warming via gated recovery (successful health probe first)
    await mailboxInStatus('failed', { consecutiveFailures: 0, lastActivityAt: now });
    res = await recoverMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    // evaluation→provisioned is map-legal; the AUTHORIZATION gate
    // refuses today (asserted below) — the transition itself is legal
    // in the map, and provisionMailbox's refusal is the blocker, not
    // a transition error.
    expect(canTransitionWarmupStatus('evaluation', 'provisioned')).toBe(true);
    // evaluation→not_configured is map-legal (reserved for provider
    // de-selection; no v1 function performs it — no route exposes it).
    expect(canTransitionWarmupStatus('evaluation', 'not_configured')).toBe(true);
    // provisioned/warming/active→failed are map-legal terminal-ish
    // failure states (entered by operators/health tooling, not v1
    // functions).
    expect(canTransitionWarmupStatus('provisioned', 'failed')).toBe(true);
    expect(canTransitionWarmupStatus('warming', 'failed')).toBe(true);
    expect(canTransitionWarmupStatus('active', 'failed')).toBe(true);
  });

  it('illegal service transitions are rejected with a validation error naming the allowed transitions', async () => {
    await mailboxInStatus('not_configured');
    let res = await pauseMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Allowed transitions from not_configured: evaluation, stopped');
    }

    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5 });
    res = await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Allowed transitions from warming: active, paused, failed, stopped');
    }

    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5 });
    res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Allowed transitions from warming:');
    }

    await mailboxInStatus('stopped');
    res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('none (terminal)');
    }

    await mailboxInStatus('evaluation');
    res = await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Allowed transitions from evaluation: provisioned, not_configured, stopped');
    }
  });
});

describe('createMailbox', () => {
  beforeEach(() => {
    mockDb.warmupMailbox.findFirst.mockResolvedValue(null);
  });

  it('creates a not_configured record with a lowercased trimmed email and audits the creation', async () => {
    const res = await createMailbox({
      user,
      emailAddress: '  Founder@Example.COM ',
      displayName: 'Primary inbox',
    });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.warmupMailbox.create.mock.calls[0][0].data;
    expect(createArgs.emailAddress).toBe('founder@example.com');
    expect(createArgs.status).toBe('not_configured');
    expect(createArgs.providerKey).toBeNull();
    expect(createArgs.rampStage).toBe(0);
    expect(createArgs.dailyVolumeCap).toBe(0);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_mailbox_created',
          resource: 'warmup_mailbox',
        }),
      })
    );
  });

  it('rejects invalid email syntax', async () => {
    for (const bad of ['not-an-email', 'a@b', 'a b@c.com', '']) {
      const res = await createMailbox({ user, emailAddress: bad });
      expect(res.ok, `email "${bad}"`).toBe(false);
      if (!res.ok) expect(res.code).toBe('validation');
    }
    expect(mockDb.warmupMailbox.create).not.toHaveBeenCalled();
  });

  it('rejects displayName over 100 characters', async () => {
    const res = await createMailbox({ user, emailAddress: 'a@b.com', displayName: 'x'.repeat(101) });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
    expect(mockDb.warmupMailbox.create).not.toHaveBeenCalled();
  });

  it('refuses a duplicate mailbox per scope (conflict)', async () => {
    mockDb.warmupMailbox.findFirst.mockResolvedValue({ id: 'existing' });
    const res = await createMailbox({ user, emailAddress: 'founder@example.com' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.warmupMailbox.create).not.toHaveBeenCalled();
  });
});

describe('role matrix (DDL: owners and admins only)', () => {
  const orgUser = (id: string) => ({ id, orgId: 'org-1' });

  function mockOrgRole(role: 'owner' | 'admin' | 'member' | 'viewer') {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue({ role });
  }

  it('a workspace MEMBER is forbidden and nothing is written', async () => {
    mockOrgRole('member');
    const res = await createMailbox({ user: orgUser('member-1'), emailAddress: 'a@b.com' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
    expect(mockDb.warmupMailbox.create).not.toHaveBeenCalled();
    expect(mockDb.auditLog.create).not.toHaveBeenCalled();
  });

  it('a workspace ADMIN may create mailboxes', async () => {
    mockOrgRole('admin');
    mockDb.warmupMailbox.findFirst.mockResolvedValue(null);
    const res = await createMailbox({ user: orgUser('admin-1'), emailAddress: 'a@b.com' });
    expect(res.ok).toBe(true);
    const createArgs = mockDb.warmupMailbox.create.mock.calls[0][0].data;
    // Org scope: the record is scoped to the WORKSPACE owner's id.
    expect(createArgs.userId).toBe('owner-1');
    expect(createArgs.orgId).toBe('org-1');
  });

  it('a workspace OWNER may create mailboxes', async () => {
    mockOrgRole('owner');
    mockDb.warmupMailbox.findFirst.mockResolvedValue(null);
    const res = await createMailbox({ user: orgUser('owner-1'), emailAddress: 'a@b.com' });
    expect(res.ok).toBe(true);
  });

  it('a user without an active membership is forbidden', async () => {
    mockDb.organization.findUnique.mockResolvedValue({ ownerId: 'owner-1' });
    mockDb.orgMember.findFirst.mockResolvedValue(null);
    const res = await createMailbox({ user: orgUser('ghost'), emailAddress: 'a@b.com' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('forbidden');
  });

  it('personal scope: the user themself is the implicit owner', async () => {
    mockDb.warmupMailbox.findFirst.mockResolvedValue(null);
    const res = await createMailbox({ user, emailAddress: 'me@me.com' });
    expect(res.ok).toBe(true);
    expect(mockDb.organization.findUnique).not.toHaveBeenCalled();
  });
});

describe('startEvaluation', () => {
  it('requires a provider that exists in the registry', async () => {
    await mailboxInStatus('not_configured');
    const res = await startEvaluation({ user, mailboxId: 'mbx-1', providerKey: 'warmcrypt' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
    expect(mockDb.warmupProviderConfig.create).not.toHaveBeenCalled();
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
  });

  it('creates the provider config in evaluation with the doc criteria and moves the mailbox to evaluation', async () => {
    await mailboxInStatus('not_configured');
    const res = await startEvaluation({ user, mailboxId: 'mbx-1', providerKey: 'warmup-inbox-saas' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('evaluation');
    expect(mailboxState.providerKey).toBe('warmup-inbox-saas');

    const cfgArgs = mockDb.warmupProviderConfig.create.mock.calls[0][0].data;
    expect(cfgArgs.status).toBe('evaluation');
    expect(cfgArgs.providerKey).toBe('warmup-inbox-saas');
    const notes = JSON.parse(cfgArgs.evaluationNotes);
    expect(notes.criteria).toEqual([...WARMUP_EVALUATION_CRITERIA]);
    expect(notes.evaluationDoc).toContain('WARMUP-PROVIDER-EVALUATION.md');

    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_provider_status_changed',
          resource: 'warmup_provider_config',
        }),
      })
    );
  });

  it('refuses to re-open an already rejected provider (the honest gate)', async () => {
    await mailboxInStatus('not_configured');
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(
      baseConfig({ status: 'rejected' })
    );
    const res = await startEvaluation({ user, mailboxId: 'mbx-1', providerKey: 'warmup-inbox-saas' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('conflict');
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
  });

  it('requires status not_configured', async () => {
    await mailboxInStatus('warming');
    const res = await startEvaluation({ user, mailboxId: 'mbx-1', providerKey: 'warmup-inbox-saas' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});

describe('authorizeProvider — the activation gate', () => {
  it('ALWAYS refuses with the exact ACTIVATION_BLOCKER and the activation requirements', async () => {
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(baseConfig({ status: 'evaluation' }));
    const res = await authorizeProvider({ user, providerKey: 'warmup-inbox-saas' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toBe(ACTIVATION_BLOCKER);
      expect(ACTIVATION_BLOCKER).toBe(REGISTRY_BLOCKER);
      expect((res.activationRequirements ?? []).length).toBeGreaterThan(0);
    }
  });

  it('records the honest rejected status with the blocker as the reason and audits it', async () => {
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(baseConfig({ status: 'evaluation' }));
    await authorizeProvider({ user, providerKey: 'warmup-inbox-saas' });
    const updateArgs = mockDb.warmupProviderConfig.update.mock.calls[0][0].data;
    expect(updateArgs.status).toBe('rejected');
    const notes = JSON.parse(updateArgs.evaluationNotes);
    expect(notes.decision).toBe('authorization_refused');
    expect(notes.reason).toBe(ACTIVATION_BLOCKER);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_provider_status_changed',
          details: expect.stringContaining('"to":"rejected"'),
        }),
      })
    );
  });

  it('creates the rejected config when none exists yet', async () => {
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(null);
    const res = await authorizeProvider({ user, providerKey: 'managed-smtp-warmup' });
    expect(res.ok).toBe(false);
    const createArgs = mockDb.warmupProviderConfig.create.mock.calls[0][0].data;
    expect(createArgs.status).toBe('rejected');
  });

  it('rejects unknown providers', async () => {
    const res = await authorizeProvider({ user, providerKey: 'nope' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});

describe('provisionMailbox — unreachable while no provider is authorized', () => {
  it('refuses with the honest blocker when the config is only in evaluation', async () => {
    await mailboxInStatus('evaluation', { providerKey: 'warmup-inbox-saas' });
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(baseConfig({ status: 'evaluation' }));
    const res = await provisionMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toBe(ACTIVATION_BLOCKER);
      expect((res.activationRequirements ?? []).length).toBeGreaterThan(0);
    }
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
  });

  it('refuses with the honest blocker when the config does not exist', async () => {
    await mailboxInStatus('evaluation', { providerKey: 'managed-smtp-warmup' });
    mockDb.warmupProviderConfig.findFirst.mockResolvedValue(null);
    const res = await provisionMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe(ACTIVATION_BLOCKER);
  });

  it('requires status evaluation (naming allowed transitions)', async () => {
    await mailboxInStatus('warming');
    const res = await provisionMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Allowed transitions from warming:');
    }
  });
});

describe('beginWarming + the ramp schedule', () => {
  it('sets ramp stage 1 and the schedule cap', async () => {
    await mailboxInStatus('provisioned');
    const res = await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    expect(mailboxState.rampStage).toBe(1);
    expect(mailboxState.dailyVolumeCap).toBe(DEFAULT_RAMP_SCHEDULE[0].dailyVolumeCap);
    expect(mailboxState.dailyVolumeCap).toBe(5);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'warmup_mailbox_updated' }),
      })
    );
  });

  it('exports the disclosed default schedule (pending owner approval)', () => {
    expect(DEFAULT_RAMP_SCHEDULE.map((s) => s.dailyVolumeCap)).toEqual([5, 10, 20, 40]);
    expect(DEFAULT_RAMP_SCHEDULE.map((s) => s.stage)).toEqual([1, 2, 3, 4]);
  });

  it('requires status provisioned', async () => {
    await mailboxInStatus('not_configured');
    const res = await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});

describe('recordWarmupExchange', () => {
  it('counts a success under the cap and resets the failure streak', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5, sentToday: 2, consecutiveFailures: 2 });
    const res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.counted).toBe(true);
      expect(res.healthProbe).toBe(false);
    }
    expect(mailboxState.sentToday).toBe(3);
    expect(mailboxState.consecutiveFailures).toBe(0);
    expect(mailboxState.lastActivityAt).not.toBeNull();
  });

  it('refuses honestly over the cap WITHOUT counting (no write)', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5, sentToday: 5 });
    mockDb.warmupMailbox.update.mockClear();
    const res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: true });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.overCap).toBe(true);
      expect(res.error).toContain('Daily volume cap reached (5/5)');
    }
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
    expect(mailboxState.sentToday).toBe(5); // unchanged
  });

  it('auto-pauses on the 3rd consecutive failure with the documented reason + audit', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5, consecutiveFailures: 2 });
    const res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.autoPaused).toBe(true);
    expect(mailboxState.status).toBe('paused');
    expect(mailboxState.pauseReason).toBe(AUTO_PAUSE_REASON);
    expect(AUTO_PAUSE_REASON).toBe('auto-paused: 3 consecutive provider failures');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_mailbox_paused',
          resource: 'warmup_mailbox',
          details: expect.stringContaining('"auto":true'),
        }),
      })
    );
  });

  it('does NOT auto-pause on fewer than 3 consecutive failures', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5, consecutiveFailures: 0 });
    let res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.autoPaused).toBe(false);
    expect(mailboxState.status).toBe('warming');

    res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: false });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.autoPaused).toBe(false);
    expect(mailboxState.status).toBe('warming');
    expect(mailboxState.consecutiveFailures).toBe(2);
  });

  it('records health probes while failed (no count, no transition)', async () => {
    await mailboxInStatus('failed', { consecutiveFailures: 2, lastActivityAt: null });
    let res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.healthProbe).toBe(true);
      expect(res.counted).toBe(false);
    }
    expect(mailboxState.status).toBe('failed'); // stays failed
    expect(mailboxState.consecutiveFailures).toBe(0);
    expect(mailboxState.lastActivityAt).not.toBeNull();
    expect(mailboxState.sentToday).toBe(0); // never counted

    res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: false });
    expect(res.ok).toBe(true);
    expect(mailboxState.consecutiveFailures).toBe(1);
    expect(mailboxState.status).toBe('failed'); // auto-pause applies to warming/active only
  });

  it('rejects exchanges in other statuses, naming allowed transitions', async () => {
    await mailboxInStatus('paused');
    const res = await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: true });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('Allowed transitions from paused:');
    }
  });
});

describe('recoverMailbox — gated on a successful probe', () => {
  it('refuses recovery without a successful recorded exchange', async () => {
    await mailboxInStatus('failed', { consecutiveFailures: 2, lastActivityAt: now });
    let res = await recoverMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');

    await mailboxInStatus('failed', { consecutiveFailures: 0, lastActivityAt: null }); // never probed
    res = await recoverMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
  });

  it('recovers failed→warming after a successful health probe', async () => {
    await mailboxInStatus('failed', { consecutiveFailures: 2, lastActivityAt: null, rampStage: 2, dailyVolumeCap: 10 });
    await recordWarmupExchange({ user, mailboxId: 'mbx-1', success: true }); // the probe
    const res = await recoverMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_mailbox_updated',
          details: expect.stringContaining('"action":"recover"'),
        }),
      })
    );
  });

  it('only works from failed', async () => {
    await mailboxInStatus('warming');
    const res = await recoverMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});

describe('advanceRampStage — bounded, completing into active', () => {
  it('walks the schedule caps and completes into active at the final cap', async () => {
    await mailboxInStatus('provisioned');
    await beginWarming({ user, mailboxId: 'mbx-1' });
    expect(mailboxState.rampStage).toBe(1);
    expect(mailboxState.dailyVolumeCap).toBe(5);

    await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(mailboxState.rampStage).toBe(2);
    expect(mailboxState.dailyVolumeCap).toBe(10);

    await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(mailboxState.rampStage).toBe(3);
    expect(mailboxState.dailyVolumeCap).toBe(20);

    await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(mailboxState.rampStage).toBe(4);
    expect(mailboxState.dailyVolumeCap).toBe(40);

    const res = await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('active');
    expect(mailboxState.rampStage).toBe(4);
    expect(mailboxState.dailyVolumeCap).toBe(40); // final stage cap
  });

  it('is bounded: advancing while active is a validation error', async () => {
    await mailboxInStatus('active', { rampStage: 4, dailyVolumeCap: 40 });
    const res = await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });

  it('only works while warming', async () => {
    await mailboxInStatus('paused', { rampStage: 1 });
    const res = await advanceRampStage({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('only advance while warming');
    }
  });
});

describe('stopMailbox — terminal', () => {
  it('stops from a live state, clears the cap, and audits', async () => {
    await mailboxInStatus('warming', { rampStage: 2, dailyVolumeCap: 10 });
    const res = await stopMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('stopped');
    expect(mailboxState.dailyVolumeCap).toBe(0);
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_mailbox_stopped',
          resource: 'warmup_mailbox',
        }),
      })
    );
  });

  it('a stopped mailbox can never transition again (terminal)', async () => {
    await mailboxInStatus('stopped');
    const res = await stopMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('none (terminal)');
    }
    const resume = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(resume.ok).toBe(false);
  });
});

describe('pause/resume', () => {
  it('pause (warming) → paused with an audited reason; resume → warming', async () => {
    await mailboxInStatus('warming', { rampStage: 2, dailyVolumeCap: 10 });
    let res = await pauseMailbox({ user, mailboxId: 'mbx-1', reason: 'weekend' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('paused');
    expect(mailboxState.pauseReason).toBe('weekend');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'warmup_mailbox_paused',
          details: expect.stringContaining('weekend'),
        }),
      })
    );

    res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('warming');
    expect(mailboxState.pauseReason).toBeNull();
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'warmup_mailbox_resumed' }),
      })
    );
  });

  it('resume of a schedule-completed pause returns to active', async () => {
    await mailboxInStatus('paused', { rampStage: 4, dailyVolumeCap: 40 });
    const res = await resumeMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(true);
    expect(mailboxState.status).toBe('active');
  });

  it('pause only works from warming/active', async () => {
    await mailboxInStatus('evaluation');
    const res = await pauseMailbox({ user, mailboxId: 'mbx-1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('validation');
  });
});

describe('updateMailbox', () => {
  it('updates displayName and audits', async () => {
    await mailboxInStatus('not_configured');
    const res = await updateMailbox({ user, mailboxId: 'mbx-1', displayName: 'Primary' });
    expect(res.ok).toBe(true);
    expect(mailboxState.displayName).toBe('Primary');
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'warmup_mailbox_updated' }),
      })
    );
  });

  it('rejects caps outside 0–200', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5 });
    for (const bad of [201, -1, 12.5]) {
      const res = await updateMailbox({ user, mailboxId: 'mbx-1', dailyVolumeCap: bad });
      expect(res.ok, `cap ${bad}`).toBe(false);
      if (!res.ok) expect(res.code).toBe('validation');
    }
  });

  it('refuses a cap > 0 outside warming/active with the documented reason', async () => {
    await mailboxInStatus('not_configured');
    const res = await updateMailbox({ user, mailboxId: 'mbx-1', dailyVolumeCap: 10 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('validation');
      expect(res.error).toContain('volume caps apply during warming/active');
    }
    expect(mockDb.warmupMailbox.update).not.toHaveBeenCalled();
  });

  it('allows a cap > 0 during warming/active', async () => {
    await mailboxInStatus('warming', { rampStage: 1, dailyVolumeCap: 5 });
    const res = await updateMailbox({ user, mailboxId: 'mbx-1', dailyVolumeCap: 7 });
    expect(res.ok).toBe(true);
    expect(mailboxState.dailyVolumeCap).toBe(7);
  });
});

describe('getWarmupOverview — the honest overview', () => {
  it('includes the blocker verbatim, the registry, and the schedule', async () => {
    mockDb.warmupMailbox.findMany.mockResolvedValue([
      baseMailbox({ status: 'warming', rampStage: 1, dailyVolumeCap: 5 }),
    ]);
    const res = await getWarmupOverview(user);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.activationBlocker).toBe(ACTIVATION_BLOCKER);
      expect(res.providers).toHaveLength(2);
      expect(res.providers.map((p: { key: string }) => p.key).sort()).toEqual([
        'managed-smtp-warmup',
        'warmup-inbox-saas',
      ]);
      for (const provider of res.providers) {
        expect(provider.authorizationState).toBe('not_authorized');
        expect(provider.activationRequirements.length).toBeGreaterThan(0);
      }
      expect(res.mailboxes[0].honestStatusNote).toContain('NO warmup email is sent');
      expect(res.defaultRampSchedule.map((s: { dailyVolumeCap: number }) => s.dailyVolumeCap)).toEqual([5, 10, 20, 40]);
    }
  });
});

describe('resetDailyCounters (no scheduler in v1)', () => {
  it('resets sentToday via updateMany for the scope', async () => {
    mockDb.warmupMailbox.updateMany.mockResolvedValue({ count: 3 });
    const res = await resetDailyCounters(user);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.reset).toBe(3);
    const args = mockDb.warmupMailbox.updateMany.mock.calls[0][0];
    expect(args.where.userId).toBe('user-1');
    expect(args.data.sentToday).toBe(0);
  });
});

describe('the provider registry honesty (performWarmupExchange never sends)', () => {
  it('every adapter throws WarmupNotAuthorizedError', async () => {
    const providers = listWarmupProviders();
    expect(providers.map((p) => p.key).sort()).toEqual(['managed-smtp-warmup', 'warmup-inbox-saas']);
    for (const provider of providers) {
      expect(provider.authorizationState()).toBe('not_authorized');
      await expect(
        provider.performWarmupExchange({
          mailbox: {
            id: 'mbx-1',
            emailAddress: 'founder@example.com',
            status: 'warming',
            rampStage: 1,
            dailyVolumeCap: 5,
            sentToday: 0,
          },
          volume: 5,
        })
      ).rejects.toBeInstanceOf(WarmupNotAuthorizedError);
    }
  });

  it('the error carries the blocker and the provider key', async () => {
    const provider = getWarmupProvider('warmup-inbox-saas');
    expect(provider).not.toBeNull();
    try {
      await provider!.performWarmupExchange({
        mailbox: {
          id: 'mbx-1',
          emailAddress: 'founder@example.com',
          status: 'warming',
          rampStage: 1,
          dailyVolumeCap: 5,
          sentToday: 0,
        },
        volume: 1,
      });
      expect.unreachable('performWarmupExchange must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(WarmupNotAuthorizedError);
      const warmupError = error as WarmupNotAuthorizedError;
      expect(warmupError.name).toBe('WarmupNotAuthorizedError');
      expect(warmupError.providerKey).toBe('warmup-inbox-saas');
      expect(warmupError.message).toContain(ACTIVATION_BLOCKER);
    }
  });

  it('getWarmupProvider returns null for unknown keys', () => {
    expect(getWarmupProvider('does-not-exist')).toBeNull();
  });
});
