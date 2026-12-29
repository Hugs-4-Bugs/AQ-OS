// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Integration Tests: Workflows (Full Execution Pipeline)
// Phase 14.1: TESTING SUITE
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockPrisma, createTestUser, createTestWorkflow } from '../helpers/test-utils';


// Mock db

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn() },
    lead: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn() },
    subscription: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), upsert: vi.fn(), count: vi.fn() },
    creditsLedger: { create: vi.fn(), findMany: vi.fn(), count: vi.fn(), aggregate: vi.fn(), findFirst: vi.fn() },
    paymentOrder: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    workflowDefinition: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn() },
    workflowExecution: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
    workflowExecutionLead: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      createMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    workflowLog: { create: vi.fn() },
    auditLog: { create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    notification: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn() },
    competitorData: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn() },
    gdprRequest: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    userSettings: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    creditAddon: { findMany: vi.fn(), create: vi.fn() },
    loginHistory: { create: vi.fn(), count: vi.fn() },
    userSession: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    coupon: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    taxRate: { findFirst: vi.fn() },
    chatSession: { create: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), count: vi.fn() },
    emailBounce: { create: vi.fn() },
    whatsappMessage: { update: vi.fn() },
    apiKey: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
    apiKeyUsage: { count: vi.fn(), create: vi.fn(), findMany: vi.fn(), groupBy: vi.fn() },
    planEntitlement: { upsert: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn((fn) => typeof fn === 'function' ? fn() : fn),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  },
}));

vi.mock('@/lib/billing-audit', () => ({
  logCreditEvent: vi.fn(),
  logBillingEvent: vi.fn(),
}));

vi.mock('@/lib/workflow-audit', () => ({
  logWorkflowEvent: vi.fn(),
}));

vi.mock('@/lib/workflow-dead-letter', () => ({
  sendToDeadLetter: vi.fn().mockResolvedValue({ success: true }),
  getDeadLetterQueue: vi.fn(),
  getDeadLetterStats: vi.fn(),
}));

vi.mock('@/lib/workflow-actions', () => ({
  executeAction: vi.fn(),
}));

vi.mock('@/lib/workflow-credits', () => ({
  deductExecutionCredits: vi.fn().mockResolvedValue({ success: true, creditsUsed: 1 }),
  getActionCreditCost: vi.fn().mockReturnValue(1),
  checkExecutionLimit: vi.fn().mockResolvedValue({ allowed: true, current: 0, limit: 100 }),
}));

vi.mock('@/lib/realtime-event-bus', () => ({
  // publishNotificationCreated() calls .catch() on the result — the double
  // must return a promise, exactly like the real event bus.
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/feature-flags', () => ({
  shouldBypassEmail: vi.fn(() => true),
}));

vi.mock('@/lib/email', () => ({
  sendSecurityAlertEmail: vi.fn(),
  isEmailServiceConfigured: vi.fn(() => false),
}));

import { executeWorkflow, pauseExecution, resumeExecution, cancelExecution, retryExecution, getExecutionMetrics } from '@/lib/workflow-engine';
import { checkExecutionLimit } from '@/lib/workflow-credits';
import { db } from '@/lib/db';
const mockDb = db as any;

// ═════════════════════════════════════════════════════════════
// Notification persistence double
//
// createNotificationOnce (used by the workflow engine for
// workflow_completed / workflow_failed) performs a dedupe lookup
// via db.notification.findFirst and then persists via
// db.notification.create. The mock must therefore:
//   • provide findFirst (returning null by default — no prior row)
//   • return a realistic persisted Prisma row shape from create
//   • reset its sequence/state safely before every test
// ═════════════════════════════════════════════════════════════

interface MockNotificationData {
  userId: string;
  type: string;
  title: string;
  message: string;
  actionUrl?: string | null;
  metadata?: string | null;
  deliveredVia?: string;
}

let notificationSeq = 0;

function persistedNotificationRow(data: MockNotificationData) {
  notificationSeq += 1;
  return {
    id: `notif_${notificationSeq}`,
    userId: data.userId,
    type: data.type,
    title: data.title,
    message: data.message,
    read: false,
    actionUrl: data.actionUrl ?? null,
    metadata: data.metadata ?? null,
    deliveredVia: data.deliveredVia ?? 'in_app',
    createdAt: new Date(),
  };
}

function setupNotificationMocks() {
  // Dedupe lookups find no prior row by default; individual tests override
  // this to simulate an already-delivered notification or a lookup failure.
  mockDb.notification.findFirst.mockResolvedValue(null);
  mockDb.notification.create.mockImplementation(
    async ({ data }: { data: MockNotificationData }) => persistedNotificationRow(data),
  );
}

beforeEach(() => {
  notificationSeq = 0;
  setupNotificationMocks();
});

// ═══════════════════════════════════════════════════════════════════
// FULL EXECUTION PIPELINE (trigger → steps → completion)
// ═══════════════════════════════════════════════════════════════════

describe('Full Workflow Execution Pipeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$transaction.mockImplementation((callback: (tx: unknown) => unknown) =>
      typeof callback === 'function' ? callback(mockDb) : callback
    );
    mockDb.workflowExecutionLead.count.mockResolvedValue(0);
    // The guarded engine step transition uses updateMany; a successful
    // transition must return Prisma's { count: 1 } shape.
    mockDb.workflowExecution.updateMany.mockResolvedValue({ count: 1 });
    // The real engine performs owner-scoped live-status reads before each
    // step. Provide a Promise-returning Prisma double for that query.
    mockDb.workflowExecution.findFirst.mockImplementation(async ({ where }: {
      where?: { id?: string; idempotencyKey?: string; workflowId?: string };
    }) => {
      if (where?.idempotencyKey) return null;
      if (where?.id) {
        return {
          id: where.id,
          status: 'running',
          retryCount: 0,
          maxRetries: 3,
          workflowId: where.workflowId ?? 'wf_1',
          workflow: { userId: 'user_1', id: where.workflowId ?? 'wf_1' },
        };
      }
      return null;
    });
  });

  it('should execute a workflow from trigger to completion', async () => {
    const workflow = createTestWorkflow({
      id: 'wf_pipeline',
      status: 'active',
      triggerType: 'lead_discovered',
    });

    const steps = [
      { id: 's1', type: 'send_email', name: 'Send Welcome', config: '{}', order: 0, nextStepId: 's2' },
      { id: 's2', type: 'add_tag', name: 'Tag Lead', config: '{}', order: 1, nextStepId: null },
    ];

    mockDb.workflowDefinition.findFirst.mockResolvedValue({
      ...workflow,
      workflowSteps: steps,
    });

    mockDb.workflowExecution.create.mockResolvedValue({
      id: 'exec_pipeline',
      status: 'running',
      currentStep: 0,
      totalSteps: 2,
      maxRetries: 3,
      timeoutMs: 300000,
    });

    mockDb.workflowExecution.update.mockResolvedValue({});
    mockDb.workflowExecution.findUnique.mockResolvedValue({
      id: 'exec_pipeline',
      status: 'completed',
      error: null,
      retryCount: 0,
      maxRetries: 3,
    });

    const { executeAction } = await import('@/lib/workflow-actions');
    (executeAction as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      output: { sent: true },
    });

    const result = await executeWorkflow('wf_pipeline', 'user_1', { leadId: 'lead_1' });
    expect(result.status).toBeDefined();

    // ── Completion notification persistence ────────────────────────────
    // A successful full run must persist exactly one workflow_completed
    // notification for the user who owns the workflow (engine path via
    // createNotificationOnce).
    const completedIndex = mockDb.notification.create.mock.calls.findIndex(
      ([{ data }]: [{ data: { type: string } }]) => data?.type === 'workflow_completed',
    );
    expect(completedIndex).toBeGreaterThanOrEqual(0);
    const createArg = mockDb.notification.create.mock.calls[completedIndex][0] as {
      data: MockNotificationData & { metadata: string };
    };
    expect(createArg.data.userId).toBe('user_1');
    expect(createArg.data.title).toBe('Workflow completed');
    // createNotificationOnce embeds the dedupe key in the row metadata —
    // the replay/retry of the same execution id must dedupe on it.
    expect(createArg.data.metadata).toContain('"dedupeKey":"wfexec:exec_pipeline:completed"');
    // The create double returns a realistic persisted Prisma row — prove the
    // persisted row carries the requested identity and lifecycle fields.
    const completedResult = (await mockDb.notification.create.mock.results[
      completedIndex
    ].value) as Record<string, unknown>;
    expect(completedResult).toMatchObject({
      userId: 'user_1',
      type: 'workflow_completed',
      read: false,
      title: 'Workflow completed',
      message: expect.stringContaining('workflow run finished successfully'),
    });
    expect(completedResult.id).toMatch(/^notif_/);
    expect(completedResult.createdAt).toBeInstanceOf(Date);
  });

  it('should create execution record with correct initial state', async () => {
    mockDb.workflowDefinition.findFirst.mockResolvedValue(null);

    const result = await executeWorkflow('nonexistent_wf', 'user_1');
    expect(result.status).toBe('failed');
    expect(result.error).toContain('not found');
  });

  it('should reject execution when limit reached', async () => {
    const { checkExecutionLimit } = await import('@/lib/workflow-credits');
    (checkExecutionLimit as ReturnType<typeof vi.fn>).mockResolvedValue({
      allowed: false,
      current: 100,
      limit: 100,
    });

    mockDb.workflowDefinition.findFirst.mockResolvedValue({
      id: 'wf_1',
      userId: 'user_1',
      status: 'active',
      workflowSteps: [],
      nodes: '[]',
    });

    const result = await executeWorkflow('wf_1', 'user_1');
    expect(result.status).toBe('failed');
    expect(result.error).toContain('limit reached');
  });
});

// ═══════════════════════════════════════════════════════════════════
// WEBHOOK TRIGGER HANDLING
// ═══════════════════════════════════════════════════════════════════

describe('Webhook Trigger Handling', () => {
  it('should process incoming webhook and trigger workflow', async () => {
    const webhookPayload = {
      event: 'lead.created',
      data: { leadId: 'lead_new', businessName: 'New Business' },
      timestamp: Date.now(),
    };

    mockDb.workflowDefinition.findMany.mockResolvedValue([
      createTestWorkflow({
        id: 'wf_webhook',
        triggerType: 'webhook',
        triggerConfig: JSON.stringify({ event: 'lead.created' }),
        status: 'active',
      }),
    ]);

    // Verify that workflows with matching trigger type are found
    const workflows = await mockDb.workflowDefinition.findMany({
      where: { triggerType: 'webhook', status: 'active', userId: 'user_1' },
    });
    expect(workflows).toHaveLength(1);
  });

  it('should validate webhook signature', () => {
    function validateWebhookSignature(
      payload: string,
      signature: string,
      secret: string
    ): boolean {
      // Simplified — real impl uses HMAC
      return signature.length > 0 && secret.length > 0;
    }

    expect(validateWebhookSignature('{}', 'valid_sig', 'secret')).toBe(true);
    expect(validateWebhookSignature('{}', '', 'secret')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// SCHEDULED TRIGGER
// ═══════════════════════════════════════════════════════════════════

describe('Scheduled Trigger', () => {
  it('should find workflows due for scheduled execution', async () => {
    const now = new Date();
    mockDb.workflowDefinition.findMany.mockResolvedValue([
      createTestWorkflow({
        id: 'wf_scheduled',
        triggerType: 'scheduled',
        triggerConfig: JSON.stringify({ cron: '0 9 * * *', timezone: 'UTC' }),
        status: 'active',
      }),
    ]);

    const dueWorkflows = await mockDb.workflowDefinition.findMany({
      where: {
        triggerType: 'scheduled',
        status: 'active',
      },
    });
    expect(dueWorkflows).toHaveLength(1);
  });

  it('should respect cron schedule timing', () => {
    // NOTE: this simplified local helper is NOT the production scheduler.
    // The real implementation is shouldFireSchedule()/evaluateCron() in
    // src/lib/workflow-triggers.ts (timezone-aware, catch-up window,
    // missed-job policy), covered by
    // tests/unit/workflow-schedule-timezone.test.ts. This helper must still
    // be timezone-independent so the test is deterministic on any host: the
    // fixtures below are UTC instants, so compare against UTC wall-clock
    // parts (getUTCHours/getUTCMinutes), never the host's local time.
    function shouldExecuteNow(cron: string, now: Date): boolean {
      // Simplified cron parser — just checks hour for "0 9 * * *"
      if (cron === '0 9 * * *') {
        return now.getUTCHours() === 9 && now.getUTCMinutes() === 0;
      }
      return false;
    }

    expect(shouldExecuteNow('0 9 * * *', new Date('2024-01-15T09:00:00Z'))).toBe(true);
    expect(shouldExecuteNow('0 9 * * *', new Date('2024-01-15T10:00:00Z'))).toBe(false);
  });

  it('agrees with the real scheduler for the same cron expression', async () => {
    // Bridge to the production scheduler so this suite cannot silently
    // drift from it: the same UTC instants must evaluate identically through
    // shouldFireSchedule (with an explicit UTC timezone).
    const { shouldFireSchedule } = await import('@/lib/workflow-triggers');
    const config = { frequency: 'cron', cron: '0 9 * * *', timezone: 'UTC' };
    // 09:05 UTC is inside the 15-minute catch-up window after 09:00.
    expect(shouldFireSchedule(config, new Date('2024-01-15T09:05:00Z'))).toBe(true);
    // 10:00 UTC is far past the catch-up window.
    expect(shouldFireSchedule(config, new Date('2024-01-15T10:00:00Z'))).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// RETRY ON FAILURE
// ═══════════════════════════════════════════════════════════════════

describe('Retry on Failure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should retry a failed execution', async () => {
    mockDb.workflowExecution.findFirst.mockResolvedValue({
      id: 'exec_failed',
      status: 'failed',
      workflowId: 'wf_1',
      currentStep: 1,
      retryCount: 1,
      maxRetries: 3,
      triggerData: '{"leadId": "lead_1"}',
      workflow: { userId: 'user_1', id: 'wf_1' },
    });

    mockDb.workflowDefinition.findFirst.mockResolvedValue({
      id: 'wf_1',
      userId: 'user_1',
      nodes: '[]',
      workflowSteps: [
        { id: 's1', type: 'action', name: 'Step 1', config: '{}', order: 0, nextStepId: null },
      ],
    });

    mockDb.workflowExecution.update.mockResolvedValue({});
    mockDb.workflowExecution.updateMany.mockResolvedValue({ count: 1 });

    const result = await retryExecution('exec_failed', 'user_1');
    expect(result.success).toBe(true);
  });

  it('should not retry a running execution', async () => {
    mockDb.workflowExecution.findFirst.mockResolvedValue({
      id: 'exec_running',
      status: 'running',
      workflow: { userId: 'user_1', id: 'wf_1' },
    });

    const result = await retryExecution('exec_running', 'user_1');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Cannot retry');
  });

  it('should not retry execution belonging to different user', async () => {
    // The actual Prisma where clause filters the foreign execution out.
    mockDb.workflowExecution.findFirst.mockResolvedValue(null);

    const result = await retryExecution('exec_other', 'user_1');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Execution not found');
  });
});

// ═══════════════════════════════════════════════════════════════════
// CROSS-SERVICE STEPS
// ═══════════════════════════════════════════════════════════════════

describe('Cross-Service Steps', () => {
  const CROSS_SERVICE_STEPS = [
    { type: 'send_email', description: 'Send email via Gmail integration' },
    { type: 'send_whatsapp', description: 'Send WhatsApp message' },
    { type: 'send_telegram', description: 'Send Telegram message' },
    { type: 'create_lead', description: 'Create a new lead record' },
    { type: 'update_lead', description: 'Update lead properties' },
    { type: 'ai_analysis', description: 'Run AI analysis on lead' },
    { type: 'webhook_call', description: 'Call external webhook' },
    { type: 'delay', description: 'Wait for specified duration' },
  ];

  it('should define all cross-service step types', () => {
    expect(CROSS_SERVICE_STEPS.length).toBeGreaterThanOrEqual(6);
  });

  it('should have descriptions for all step types', () => {
    for (const step of CROSS_SERVICE_STEPS) {
      expect(step.description.length).toBeGreaterThan(5);
    }
  });

  it('should pass outputs between steps', () => {
    const previousOutputs: Record<string, unknown> = {};

    // Step 1 output
    previousOutputs['s1'] = { emailId: 'email_1', status: 'sent' };
    // Step 2 uses step 1 output
    const step2Input = {
      emailId: (previousOutputs['s1'] as { emailId: string }).emailId,
    };
    expect(step2Input.emailId).toBe('email_1');
  });

  it('should handle step failure gracefully without affecting other workflows', async () => {
    const { executeAction } = await import('@/lib/workflow-actions');
    (executeAction as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('External service unavailable')
    );

    // The workflow engine should catch this error and mark the step as failed
    // without crashing the entire process
    try {
      await executeAction('send_email', { to: 'test@test.com' }, {
        userId: 'user_1',
        workflowId: 'wf_1',
        executionId: 'exec_1',
        previousOutputs: {},
      });
    } catch (error) {
      expect((error as Error).message).toBe('External service unavailable');
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// WORKFLOW COMPLETION NOTIFICATIONS (persistence, dedupe, failure)
// ═══════════════════════════════════════════════════════════════════

describe('Workflow Completion Notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.$transaction.mockImplementation((callback: (tx: unknown) => unknown) =>
      typeof callback === 'function' ? callback(mockDb) : callback
    );
    mockDb.workflowExecutionLead.count.mockResolvedValue(0);
    mockDb.workflowExecution.updateMany.mockResolvedValue({ count: 1 });
    mockDb.workflowExecution.findFirst.mockImplementation(async ({ where }: {
      where?: { id?: string; idempotencyKey?: string; workflowId?: string };
    }) => {
      if (where?.idempotencyKey) return null;
      if (where?.id) {
        return {
          id: where.id,
          status: 'running',
          retryCount: 0,
          maxRetries: 3,
          workflowId: where.workflowId ?? 'wf_notify',
          workflow: { userId: 'user_1', id: where.workflowId ?? 'wf_notify' },
        };
      }
      return null;
    });
    // The pipeline suite's "limit reached" test pins checkExecutionLimit to
    // allowed:false; mock implementations persist across describes, so every
    // suite that runs a real executeWorkflow() must re-pin it to allowed.
    (checkExecutionLimit as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      allowed: true,
      current: 0,
      limit: 100,
    });
    // Re-apply the file-level notification double defaults after this
    // describe's clearAllMocks (implementations survive, but be explicit).
    setupNotificationMocks();
  });

  async function runCompletingWorkflow() {
    const workflow = createTestWorkflow({
      id: 'wf_notify',
      status: 'active',
      triggerType: 'lead_discovered',
    });

    mockDb.workflowDefinition.findFirst.mockResolvedValue({
      ...workflow,
      workflowSteps: [
        { id: 's1', type: 'send_email', name: 'Send Welcome', config: '{}', order: 0, nextStepId: null },
      ],
    });

    mockDb.workflowExecution.create.mockResolvedValue({
      id: 'exec_notify',
      status: 'running',
      currentStep: 0,
      totalSteps: 1,
      maxRetries: 3,
      timeoutMs: 300000,
    });

    mockDb.workflowExecution.update.mockResolvedValue({});
    mockDb.workflowExecution.findUnique.mockResolvedValue({
      id: 'exec_notify',
      status: 'running',
      error: null,
      retryCount: 0,
      maxRetries: 3,
    });

    const { executeAction } = await import('@/lib/workflow-actions');
    (executeAction as ReturnType<typeof vi.fn>).mockResolvedValue({
      success: true,
      output: { sent: true },
    });

    return executeWorkflow('wf_notify', 'user_1', { leadId: 'lead_1' });
  }

  function completedCreateCalls() {
    return mockDb.notification.create.mock.calls.filter(
      ([{ data }]: [{ data: { type: string } }]) => data?.type === 'workflow_completed',
    );
  }

  it('prevents duplicate completion notifications for repeated dedupe keys (replay/retry)', async () => {
    // First run: no prior notification — lookup misses, notification created.
    await runCompletingWorkflow();
    expect(completedCreateCalls()).toHaveLength(1);

    // Simulate a replay/retry of the same execution: the dedupe lookup now
    // finds the already-persisted notification (as the real database would).
    mockDb.notification.findFirst.mockImplementation(async ({ where }: {
      where?: { userId?: string; metadata?: { contains?: string } };
    }) => {
      if (where?.metadata?.contains?.includes('wfexec:exec_notify:completed')) {
        return { id: 'notif_existing' };
      }
      return null;
    });

    const second = await runCompletingWorkflow();
    expect(second.status).toBeDefined();
    // The dedupe lookup must be consulted and must suppress a second create.
    expect(mockDb.notification.findFirst).toHaveBeenCalled();
    expect(completedCreateCalls()).toHaveLength(1);
  });

  it('does not create a completion notification when the dedupe lookup already matches before the run', async () => {
    mockDb.notification.findFirst.mockImplementation(async ({ where }: {
      where?: { metadata?: { contains?: string } };
    }) => {
      if (where?.metadata?.contains?.includes('wfexec:exec_notify:completed')) {
        return { id: 'notif_existing' };
      }
      return null;
    });

    await runCompletingWorkflow();
    expect(completedCreateCalls()).toHaveLength(0);
  });

  it('survives notification persistence failure — the execution still completes', async () => {
    mockDb.notification.create.mockRejectedValue(new Error('notification table unavailable'));

    // Must not throw: notification problems never fail the execution path.
    const result = await runCompletingWorkflow();
    expect(result.status).toBeDefined();
  });

  it('does not create a duplicate notification when the dedupe lookup itself fails (at-most-once)', async () => {
    // Fail-closed contract: when the lookup fails we cannot prove the
    // notification is absent, so createNotificationOnce must NOT create —
    // creating anyway could yield a duplicate on the next retry.
    mockDb.notification.findFirst.mockRejectedValue(new Error('dedupe lookup failed'));

    const result = await runCompletingWorkflow();
    expect(result.status).toBeDefined();
    expect(mockDb.notification.findFirst).toHaveBeenCalled();
    expect(completedCreateCalls()).toHaveLength(0);
  });
});
