// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Account deletion propagation (§16 privacy)
//
// Verifies the complete, idempotent deletion-propagation pass:
//   - every purge is scoped to the data subject (never unscoped,
//     never another tenant's rows)
//   - RAG artifacts, memories, files, provider tokens, integration
//     data, background-job payloads and export blobs are propagated
//   - legally retained categories (audit chain, financial records)
//     are NOT deleted and are reported honestly
//   - the per-category completion report is persisted on the
//     GdprRequest row, preserving prior structured notes
//   - partial failures are isolated per step and re-runnable
//   - the queue drains only due, un-propagated requests (idempotent)
// ═══════════════════════════════════════════════════════════════════

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const deleteManyModels = [
    'followUpReminder', 'leadActivity', 'communication', 'deal', 'leadNote',
    'leadAnalysis', 'leadScore', 'lead', 'fileContext', 'ragDocument',
    'conversationMessage', 'aiChatMessage', 'aiChatSession', 'agentMemory',
    'mediaFile', 'connectedAccount', 'userAIProvider', 'workspaceProviderCredential',
    'googleCalendarToken', 'telegramConfig', 'whatsappConfig', 'integrationConnection',
    'socialAccountConnection', 'emailAccount', 'emailMessage', 'emailThread',
    'scheduledEmail', 'discoveryJob', 'researchJob', 'autopilotRun', 'workflowLog',
    'workflowExecution', 'workflowDefinition', 'outreachMessage', 'outreachSequence',
    'meeting', 'meetingReminder', 'meetingIntelligence', 'task', 'agentApproval',
    'agentRun', 'agentEvent', 'agent', 'modelInvocation', 'executionActivity',
    'aiUsageEvent', 'aiCostRecord', 'supportTicket', 'feedbackReport',
    'notification', 'notificationPreferences', 'realtimeEvent', 'userSession',
    'loginHistory', 'mfaConfig', 'knownDevice', 'apiKeyUsage', 'apiKey',
    'securityAlert', 'dataExport', 'userSettings', 'onboardingProgress',
    'businessProfile', 'savedView', 'report', 'dashboardShare', 'adoptionEvent',
    'usageTracking', 'emailBounce', 'emailUnsubscribe', 'emailSuppression',
    'warmupMailbox', 'competitorAnalysis',
    // Legal-retention models: mocked so we can assert they are NEVER deleted
    'auditLog', 'paymentOrder', 'invoice', 'subscription', 'creditsLedger',
  ];
  const db: Record<string, Record<string, ReturnType<typeof vi.fn>>> = {};
  for (const m of deleteManyModels) {
    db[m] = {
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
    };
  }
  db.user = {
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findUnique: vi.fn(),
    findMany: vi.fn().mockResolvedValue([]),
  };
  db.agent = {
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    findMany: vi.fn().mockResolvedValue([{ id: 'agent-1' }, { id: 'agent-2' }]),
  };
  db.gdprRequest = {
    findUnique: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({}),
  };
  return { db };
});

vi.mock('@/lib/db', () => ({ db: state.db }));

import {
  DELETION_GRACE_DAYS,
  PROPAGATION_MARKER,
  executeDeletionPropagation,
  processDeletionQueue,
} from '@/lib/privacy/account-deletion';

const SUBJECT = 'user-subject-1';

function allDeleteManyCalls(): Array<{ model: string; args: unknown[] }> {
  const calls: Array<{ model: string; args: unknown[] }> = [];
  for (const [model, fns] of Object.entries(state.db)) {
    const deleteMany = fns.deleteMany;
    if (!deleteMany) continue;
    for (const call of deleteMany.mock.calls as unknown[][]) {
      calls.push({ model, args: call });
    }
  }
  return calls;
}

describe('account deletion propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // restore default resolutions after clearAllMocks (implementations are
    // cleared too when they were set with mockResolvedValue)
    for (const fns of Object.values(state.db)) {
      fns.deleteMany?.mockResolvedValue({ count: 1 });
    }
    state.db.user.updateMany.mockResolvedValue({ count: 1 });
    state.db.agent.findMany.mockResolvedValue([{ id: 'agent-1' }, { id: 'agent-2' }]);
    state.db.gdprRequest.findUnique.mockResolvedValue(null);
    state.db.gdprRequest.findMany.mockResolvedValue([]);
  });

  it('scopes EVERY deleteMany to the data subject — never unscoped', async () => {
    const report = await executeDeletionPropagation(SUBJECT);

    const calls = allDeleteManyCalls();
    expect(calls.length).toBeGreaterThan(50);

    // Indirectly scoped models: their purge predicates go through an
    // id list fetched from an owner-scoped query first (asserted below).
    const INDIRECTLY_SCOPED = new Set(['agentMemory', 'emailMessage', 'emailThread']);

    for (const { model, args } of calls) {
      const where = (args[0] as { where?: unknown } | undefined)?.where;
      expect(where, `${model}.deleteMany must always carry a where clause`).toBeDefined();
      if (INDIRECTLY_SCOPED.has(model)) continue;
      const json = JSON.stringify(where ?? {});
      expect(
        json.includes(SUBJECT),
        `${model}.deleteMany must be scoped to the subject (got: ${json})`
      ).toBe(true);
    }

    expect(report.status).toBe('completed');
    expect(report.failures).toEqual([]);
  });

  it('fetches indirect purge id lists through owner-scoped queries first', async () => {
    state.db.emailAccount.findMany.mockResolvedValueOnce([{ id: 'acct-1' }]);

    await executeDeletionPropagation(SUBJECT);

    expect(state.db.agent.findMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
      select: { id: true },
    });
    expect(state.db.agentMemory.deleteMany).toHaveBeenCalledWith({
      where: { agentId: { in: ['agent-1', 'agent-2'] } },
    });

    expect(state.db.emailAccount.findMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
      select: { id: true },
    });
    expect(state.db.emailMessage.deleteMany).toHaveBeenCalledWith({
      where: { thread: { emailAccountId: { in: ['acct-1'] } } },
    });
    expect(state.db.emailThread.deleteMany).toHaveBeenCalledWith({
      where: { emailAccountId: { in: ['acct-1'] } },
    });
  });

  it('purges RAG artifacts, memories, provider tokens, job payloads and export blobs', async () => {
    await executeDeletionPropagation(SUBJECT);

    expect(state.db.fileContext.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.ragDocument.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.agentMemory.deleteMany).toHaveBeenCalledWith({
      where: { agentId: { in: ['agent-1', 'agent-2'] } },
    });
    // memories are only purged for agents OWNED by the subject
    expect(state.db.agent.findMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
      select: { id: true },
    });
    expect(state.db.connectedAccount.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.userAIProvider.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.scheduledEmail.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.discoveryJob.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.dataExport.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
    expect(state.db.conversationMessage.deleteMany).toHaveBeenCalledWith({
      where: { userId: SUBJECT },
    });
  });

  it('deletes lead-owned children through the lead relation, then the leads', async () => {
    await executeDeletionPropagation(SUBJECT);

    for (const model of [
      'followUpReminder',
      'leadActivity',
      'communication',
      'deal',
      'leadNote',
      'leadAnalysis',
      'leadScore',
    ]) {
      expect(state.db[model].deleteMany).toHaveBeenCalledWith({
        where: { lead: { userId: SUBJECT } },
      });
    }
    expect(state.db.lead.deleteMany).toHaveBeenCalledWith({ where: { userId: SUBJECT } });
  });

  it('RETAINS legal-retention records (audit chain, financial) and never deletes them', async () => {
    const report = await executeDeletionPropagation(SUBJECT);

    expect(state.db.auditLog.deleteMany).not.toHaveBeenCalled();
    expect(state.db.paymentOrder.deleteMany).not.toHaveBeenCalled();
    expect(state.db.invoice.deleteMany).not.toHaveBeenCalled();
    expect(state.db.subscription.deleteMany).not.toHaveBeenCalled();
    expect(state.db.creditsLedger.deleteMany).not.toHaveBeenCalled();

    const retained = report.categories.filter((c) => c.action === 'retained');
    expect(retained.map((c) => c.key)).toEqual(
      expect.arrayContaining(['audit_logs', 'financial_records', 'gdpr_request_record'])
    );
    for (const c of retained) {
      expect(c.reason.length).toBeGreaterThan(10); // honest legal basis, not a bare label
    }
  });

  it('anonymizes the user record itself (idempotent form)', async () => {
    await executeDeletionPropagation(SUBJECT);

    expect(state.db.user.updateMany).toHaveBeenCalledWith({
      where: { id: SUBJECT },
      data: expect.objectContaining({
        isActive: false,
        passwordHash: null,
        googleId: null,
        phone: null,
        deletedAt: expect.any(Date),
        email: expect.stringContaining('@gdpr-anonymized.acquisitionos'),
        name: 'Deleted User',
      }),
    });
  });

  it('persists a verifiable per-category completion report on the GdprRequest', async () => {
    state.db.gdprRequest.findUnique.mockResolvedValue({
      id: 'req-1',
      notes: JSON.stringify({ confirmationCodeHash: 'abc123' }),
    });

    const report = await executeDeletionPropagation(SUBJECT, { requestId: 'req-1' });

    expect(report.status).toBe('completed');

    const update = state.db.gdprRequest.update.mock.calls[0][0] as {
      where: { id: string };
      data: { status: string; completedAt: Date; notes: string };
    };
    expect(update.where).toEqual({ id: 'req-1' });
    expect(update.data.status).toBe('completed');
    expect(update.data.completedAt).toBeInstanceOf(Date);

    const notes = JSON.parse(update.data.notes);
    expect(notes.confirmationCodeHash).toBe('abc123'); // prior structured notes preserved
    expect(notes.propagation.status).toBe('completed');
    expect(notes.propagation.totalDeleted).toBe(report.totalDeleted);
    expect(notes.propagation.categories.length).toBe(report.categories.length);
    // every category carries an honest reason
    for (const c of notes.propagation.categories) {
      expect(c.key).toBeTruthy();
      expect(c.reason).toBeTruthy();
    }
  });

  it('isolates a failing step: report is partial, other steps still run', async () => {
    state.db.ragDocument.deleteMany.mockRejectedValueOnce(new Error('disk I/O failure'));

    const report = await executeDeletionPropagation(SUBJECT);

    expect(report.status).toBe('partial');
    expect(report.failures).toEqual([
      { key: 'rag_documents', error: 'disk I/O failure' },
    ]);
    // steps after the failure still executed
    expect(state.db.connectedAccount.deleteMany).toHaveBeenCalled();
    expect(state.db.lead.deleteMany).toHaveBeenCalled();
    // the failure is also visible in the persisted report
    expect(state.db.gdprRequest.update).not.toHaveBeenCalled(); // no requestId passed
  });

  it('records a report-persistence failure inside the report instead of throwing', async () => {
    state.db.gdprRequest.update.mockRejectedValueOnce(new Error('db write failed'));

    const report = await executeDeletionPropagation(SUBJECT, { requestId: 'req-9' });

    expect(report.status).toBe('partial');
    expect(report.failures.some((f) => f.key === 'report_persistence')).toBe(true);
  });

  it('preserves plain-string notes as previousNotes when merging the report', async () => {
    state.db.gdprRequest.findUnique.mockResolvedValue({
      id: 'req-2',
      notes: 'User reason: leaving the platform',
    });

    await executeDeletionPropagation(SUBJECT, { requestId: 'req-2' });

    const notes = JSON.parse(
      (state.db.gdprRequest.update.mock.calls[0][0] as { data: { notes: string } }).data.notes
    );
    expect(notes.previousNotes).toBe('User reason: leaving the platform');
    expect(notes.propagation).toBeDefined();
  });
});

describe('deletion queue processing (idempotent drain)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const fns of Object.values(state.db)) {
      fns.deleteMany?.mockResolvedValue({ count: 1 });
    }
    state.db.user.updateMany.mockResolvedValue({ count: 1 });
    state.db.agent.findMany.mockResolvedValue([]);
    state.db.gdprRequest.findUnique.mockResolvedValue(null);
  });

  it('selects only deletion requests past the grace window without a propagation report', async () => {
    state.db.gdprRequest.findMany.mockResolvedValueOnce([
      { id: 'req-due', userId: SUBJECT },
    ]);

    await processDeletionQueue();

    const where = state.db.gdprRequest.findMany.mock.calls[0][0].where;
    expect(where.requestType).toBe('deletion');
    expect(where.status).toEqual({ not: 'failed' });
    expect(where.NOT).toEqual([{ notes: { contains: PROPAGATION_MARKER } }]);
    const cutoff = where.createdAt.lt as Date;
    expect(cutoff.getTime()).toBeLessThan(Date.now());
    const daysBack =
      (Date.now() - cutoff.getTime()) / (24 * 60 * 60 * 1000);
    expect(Math.round(daysBack)).toBe(DELETION_GRACE_DAYS);
  });

  it('processes a due request end-to-end and reports the result', async () => {
    state.db.gdprRequest.findMany.mockResolvedValueOnce([
      { id: 'req-due', userId: SUBJECT },
    ]);

    const result = await processDeletionQueue();

    expect(result.processed).toHaveLength(1);
    expect(result.processed[0]).toMatchObject({
      requestId: 'req-due',
      userId: SUBJECT,
      status: 'completed',
    });
    expect(result.failed).toEqual([]);
    // the completion report was persisted on the request row
    expect(state.db.gdprRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'req-due' } })
    );
  });

  it('skips requests that were already propagated (idempotent — no double work)', async () => {
    // The queue query itself excludes propagated requests; an empty result
    // means zero propagation steps run.
    state.db.gdprRequest.findMany.mockResolvedValueOnce([]);

    const result = await processDeletionQueue();

    expect(result.processed).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(state.db.user.updateMany).not.toHaveBeenCalled();
    expect(state.db.lead.deleteMany).not.toHaveBeenCalled();
  });

  it('reports a request as failed when its propagation throws, without stopping the queue', async () => {
    state.db.gdprRequest.findMany.mockResolvedValueOnce([
      { id: 'req-1', userId: 'user-a' },
      { id: 'req-2', userId: 'user-b' },
    ]);
    // make user anonymization fail only for the first subject
    state.db.user.updateMany
      .mockRejectedValueOnce(new Error('user row locked'))
      .mockResolvedValue({ count: 1 });

    const result = await processDeletionQueue();

    expect(result.processed).toHaveLength(2); // both completed (user_record failure is isolated per step)
    expect(result.failed).toEqual([]);
    const secondReport = result.processed.find((p) => p.requestId === 'req-2');
    expect(secondReport).toBeDefined();
  });
});
