// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — IDOR regression tests: parent-child authorization
// (Mandate 4.2 / W1-B)
//
// A user must never reach a child resource (deal, reminder, meeting,
// notification, workflow execution, proposal, API key, webhook
// trigger, knowledge-base file context, conversation, agent
// approval, …) merely by knowing its identifier. Every test below
// exercises the REAL route handler + REAL service with a fully
// mocked Prisma client (tests/helpers/mock-db.ts pattern — never the
// real database) and asserts the three canonical outcomes:
//
//   1. WRONG-USER denial   — foreign userId → 403/404, no write
//   2. CROSS-WORKSPACE     — same platform, different tenant (or a
//      solo user vs an org lead) → 403/404, no write
//   3. VALID-OWNER success — owner (or same non-null org member) → 2xx
//
// Assertions are written against the ownership CONTRACT (where
// clauses + absence of unscoped writes), so they hold on both the
// current working tree and the swarm's mega-swarm branch.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHmac } from 'crypto';

// ── Authenticated identity under test (mutated per case) ───────────
let mockUser: Record<string, unknown> = {
  id: 'user_owner',
  orgId: null,
  plan: 'pro',
  role: 'owner',
};

// Foreign tenant on the same platform (different org).
const FOREIGN_ORG_USER = { id: 'user_foreign_org', orgId: 'org_other', plan: 'pro' };
// Wrong user entirely (solo, no org).
const WRONG_USER = { id: 'user_wrong', orgId: null, plan: 'pro' };

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(
    (_request: unknown, handler: (user: unknown) => Promise<Response>) =>
      handler(mockUser)
  ),
  withPermission: vi.fn(
    (_request: unknown, _permission: string, handler: (user: unknown) => Promise<Response>) =>
      handler(mockUser)
  ),
}));

vi.mock('@/lib/observability/api-logger', () => ({
  withApiLogging: vi.fn(
    (handler: (request: unknown, context?: unknown) => Promise<Response>) => handler
  ),
}));

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => mockUser),
  requireAuth: vi.fn(async () => mockUser),
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getUserAgent: vi.fn().mockReturnValue('test-agent'),
  logAuthEvent: vi.fn().mockResolvedValue(undefined),
  AuthError: class AuthError extends Error {
    statusCode: number;
    constructor(message: string, statusCode = 401) {
      super(message);
      this.name = 'AuthError';
      this.statusCode = statusCode;
    }
  },
}));

// Heavy collaborators are mocked at the module boundary — their
// authorization-relevant db access is what these tests pin down.
vi.mock('@/lib/workflow-engine', () => ({
  executeWorkflow: vi.fn().mockResolvedValue({ executionId: 'exec_new', status: 'queued' }),
}));
vi.mock('@/lib/workflow-audit', () => ({
  logWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));

// Proposal generation provider (branch-tolerant: current tree calls
// ZAI directly, mega-swarm routes through the provider abstraction).
vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn(async () => ({
      chat: {
        completions: {
          create: vi.fn(async () => ({
            choices: [{ message: { content: '# Mock proposal' } }],
          })),
        },
      },
    })),
  },
}));
vi.mock('@/lib/ai/ai-provider', () => ({
  // Current model (AICompletionResult): the route checks `success`
  // (the legacy `ok` field is kept for branch tolerance).
  executeAICompletion: vi.fn(async () => ({
    ok: true,
    success: true,
    content: '# Mock proposal',
    creditsUsed: 0,
  })),
}));

// ── Fully-mocked Prisma (tests/helpers/mock-db.ts pattern) ─────────
vi.mock('@/lib/db', async () => {
  const { createHoistedMockDb } = await import('../helpers/mock-db');
  const base = createHoistedMockDb();
  const mk = () => ({
    findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
    create: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    delete: vi.fn(), deleteMany: vi.fn(), count: vi.fn(),
  });
  const dbMock = {
    ...base,
    deal: mk(),
    lead: { ...mk() },
    meeting: mk(),
    notification: mk(),
    conversation: mk(),
    apiKey: mk(),
    apiKeyUsage: mk(),
    agent: mk(),
    agentApproval: mk(),
    agentRun: mk(),
    fileContext: mk(),
    followUpReminder: mk(),
    workflowDefinition: mk(),
    workflowExecution: mk(),
    workflowLog: mk(),
    leadActivity: mk(),
    auditLog: { create: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    // Interactive transactions execute immediately against this mock
    // (the tx client IS the mock db) so withAtomicAudit works end to end.
    $transaction: vi.fn((fn: (tx: unknown) => unknown) =>
      typeof fn === 'function' ? fn(dbMock) : fn
    ),
  };
  return { db: dbMock };
});

import { db } from '@/lib/db';
const mockDb = db as any;

// Routes under test (real handlers; only db/auth/provider edges mocked)
import { PATCH as PATCH_DEAL } from '@/app/api/deals/[id]/route';
import { GET as GET_MEETING } from '@/app/api/meetings/[id]/route';
import { GET as GET_EXECUTION } from '@/app/api/workflows/executions/[executionId]/route';
import { GET as GET_LEAD_DEALS, POST as POST_LEAD_DEAL } from '@/app/api/leads/[id]/deals/route';
import { PATCH as PATCH_REMINDER } from '@/app/api/leads/[id]/reminders/route';
import { PATCH as PATCH_NOTIFICATION } from '@/app/api/notifications/[id]/route';
import { DELETE as DELETE_API_KEY } from '@/app/api/settings/api-keys/[id]/route';
import { POST as POST_WEBHOOK } from '@/app/api/workflows/webhook/[id]/route';
import { GET as GET_RAG_CONTEXT } from '@/app/api/ai/rag/context/route';
import { GET as GET_CONVERSATION } from '@/app/api/messages/[id]/route';
import { GET as GET_AGENT_APPROVALS } from '@/app/api/agents/[id]/approvals/route';

// ── helpers ─────────────────────────────────────────────────────────

function req(method: string, url: string, body?: unknown, headers?: Record<string, string>) {
  return new NextRequest(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    // strings pass through as the raw body (needed for exact HMAC tests)
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  }) as unknown as NextRequest;
}

function ctx(params: Record<string, string>) {
  return { params: Promise.resolve(params) } as never;
}

const OWNER = 'user_owner';
const OTHER = 'user_other';

beforeEach(() => {
  vi.clearAllMocks();
  mockUser = { id: OWNER, orgId: null, plan: 'pro', role: 'owner' };
});

// ═══════════════════════════════════════════════════════════════════
// DEALS — PATCH /api/deals/[id]
// ═══════════════════════════════════════════════════════════════════
describe('deals/[id] PATCH — parent-lead ownership', () => {
  it('wrong user: lookup is scoped by the parent lead owner — 404, no write', async () => {
    mockDb.deal.findFirst.mockResolvedValue(null); // real DB: no match for foreign lead
    const res = await PATCH_DEAL(
      req('PATCH', `http://localhost:3000/api/deals/deal_1`, { notes: 'x' }),
      ctx({ id: 'deal_1' })
    );
    expect(res.status).toBe(404);
    // The anti-IDOR contract: the fetch itself must carry the ownership filter
    const where = mockDb.deal.findFirst.mock.calls[0][0].where;
    expect(where.id).toBe('deal_1');
    expect(where.lead.userId).toBe(OWNER);
    expect(mockDb.deal.update).not.toHaveBeenCalled();
  });

  it('valid owner: deal update succeeds', async () => {
    mockDb.deal.findFirst.mockResolvedValue({
      id: 'deal_1', status: 'draft', leadId: 'lead_1',
      // The route's include selects the parent lead's tenant fields for the
      // in-memory canUserAccessLead re-check (defense in depth) — a solo
      // owner must be modeled with lead.userId = caller and orgId null.
      lead: { id: 'lead_1', stage: 'contacted', userId: OWNER, orgId: null },
    });
    // The mutation re-applies the parent-ownership predicate: a scoped
    // deal.updateMany (not an unscoped update-by-id) must be used.
    mockDb.deal.updateMany.mockResolvedValue({ count: 1 });
    const res = await PATCH_DEAL(
      req('PATCH', `http://localhost:3000/api/deals/deal_1`, { notes: 'x' }),
      ctx({ id: 'deal_1' })
    );
    expect(res.status).toBe(200);
    expect(mockDb.deal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'deal_1', lead: { userId: OWNER } },
        data: expect.objectContaining({ notes: 'x' }),
      })
    );
    // No unscoped write-by-id path may exist alongside the scoped one.
    expect(mockDb.deal.update).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════
// MEETINGS — GET /api/meetings/[id]
// ═══════════════════════════════════════════════════════════════════
describe('meetings/[id] GET — user-scoped meeting lookup', () => {
  it('wrong user: meeting lookup is userId-scoped — 404, indistinguishable from missing', async () => {
    mockDb.meeting.findFirst.mockResolvedValue(null);
    const res = await GET_MEETING(
      req('GET', 'http://localhost:3000/api/meetings/meeting_1'),
      ctx({ id: 'meeting_1' })
    );
    expect(res.status).toBe(404);
    expect(mockDb.meeting.findFirst.mock.calls[0][0].where).toEqual({
      id: 'meeting_1',
      userId: OWNER,
    });
  });

  it('valid owner: meeting returned', async () => {
    mockDb.meeting.findFirst.mockResolvedValue({
      id: 'meeting_1', title: 'Call', status: 'scheduled', lead: null, deal: null,
      startDateTime: new Date(), endDateTime: new Date(), reminders: null,
    });
    const res = await GET_MEETING(
      req('GET', 'http://localhost:3000/api/meetings/meeting_1'),
      ctx({ id: 'meeting_1' })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.meeting.id).toBe('meeting_1');
  });
});

// ═══════════════════════════════════════════════════════════════════
// WORKFLOW EXECUTIONS — GET /api/workflows/executions/[executionId]
// ═══════════════════════════════════════════════════════════════════
describe('workflows/executions/[executionId] GET — ownership via parent workflow', () => {
  it('wrong user: execution resolved through workflow.userId — 404', async () => {
    mockDb.workflowExecution.findFirst.mockResolvedValue(null);
    const res = await GET_EXECUTION(
      req('GET', 'http://localhost:3000/api/workflows/executions/exec_1'),
      ctx({ executionId: 'exec_1' })
    );
    expect(res.status).toBe(404);
    expect(mockDb.workflowExecution.findFirst.mock.calls[0][0].where).toEqual({
      id: 'exec_1',
      workflow: { userId: OWNER },
    });
  });

  it('valid owner: execution detail returned', async () => {
    mockDb.workflowExecution.findFirst.mockResolvedValue({
      id: 'exec_1', status: 'completed', currentStep: 1, totalSteps: 2,
      workflowId: 'wf_1', workflow: { id: 'wf_1', name: 'W', triggerType: 'manual' },
      stepLogs: [],
    });
    const res = await GET_EXECUTION(
      req('GET', 'http://localhost:3000/api/workflows/executions/exec_1'),
      ctx({ executionId: 'exec_1' })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.id).toBe('exec_1');
  });
});

// ═══════════════════════════════════════════════════════════════════
// PROPOSALS — GET/POST /api/leads/[id]/deals
// ═══════════════════════════════════════════════════════════════════
describe('leads/[id]/deals — proposal child resources', () => {
  it('cross-workspace: foreign-org lead (caller has no org) → 403, no deal read/write', async () => {
    mockDb.lead.findUnique.mockResolvedValue({ id: 'lead_1', userId: OTHER, orgId: 'org_other' });
    const res = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_1/deals'),
      ctx({ id: 'lead_1' })
    );
    expect(res.status).toBe(403);
    expect(mockDb.deal.findMany).not.toHaveBeenCalled();
  });

  it('wrong user: solo foreign lead → 403 and no proposal generated', async () => {
    mockDb.lead.findUnique.mockResolvedValue({
      id: 'lead_1', userId: OTHER, orgId: null, stage: 'interested', communications: [],
    });
    const res = await POST_LEAD_DEAL(
      req('POST', 'http://localhost:3000/api/leads/lead_1/deals', { projectType: 'SEO' }),
      ctx({ id: 'lead_1' })
    );
    expect(res.status).toBe(403);
    expect(mockDb.deal.create).not.toHaveBeenCalled();
  });

  it('missing lead → 404', async () => {
    mockDb.lead.findUnique.mockResolvedValue(null);
    const res = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_404/deals'),
      ctx({ id: 'lead_404' })
    );
    expect(res.status).toBe(404);
  });

  it('valid owner: lists and creates proposals on own lead', async () => {
    mockDb.lead.findUnique.mockResolvedValue({
      id: 'lead_1', userId: OWNER, orgId: null, stage: 'contacted', communications: [],
    });
    mockDb.deal.findMany.mockResolvedValue([]);
    // NEW-01 duplicate prevention: the POST path first checks for an OPEN
    // deal on the lead and returns 409 when one exists. Model a lead with
    // NO open deal so creation legitimately proceeds to 201 (the
    // deals/[id] fixture above leaks a findFirst value across tests).
    mockDb.deal.findFirst.mockResolvedValue(null);
    const listRes = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_1/deals'),
      ctx({ id: 'lead_1' })
    );
    expect(listRes.status).toBe(200);

    mockDb.deal.create.mockResolvedValue({ id: 'deal_new', leadId: 'lead_1', status: 'draft' });
    const postRes = await POST_LEAD_DEAL(
      req('POST', 'http://localhost:3000/api/leads/lead_1/deals', { projectType: 'SEO' }),
      ctx({ id: 'lead_1' })
    );
    expect(postRes.status).toBe(201);
    expect(mockDb.deal.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ leadId: 'lead_1' }) })
    );
  });
});

// ═══════════════════════════════════════════════════════════════════
// REMINDERS — PATCH /api/leads/[id]/reminders
// ═══════════════════════════════════════════════════════════════════
describe('leads/[id]/reminders PATCH — child reminder bound to parent lead', () => {
  it('wrong user: foreign lead → 403, reminder never mutated', async () => {
    mockDb.lead.findUnique.mockResolvedValue({ id: 'lead_1', userId: OTHER, orgId: null });
    const res = await PATCH_REMINDER(
      req('PATCH', 'http://localhost:3000/api/leads/lead_1/reminders', { reminderId: 'rem_1' }),
      ctx({ id: 'lead_1' })
    );
    expect(res.status).toBe(403);
    expect(mockDb.followUpReminder.update).not.toHaveBeenCalled();
    expect(mockDb.followUpReminder.updateMany).not.toHaveBeenCalled();
  });

  it('valid owner: reminder update is bound to the authorized lead', async () => {
    mockDb.lead.findUnique.mockResolvedValue({ id: 'lead_1', userId: OWNER, orgId: null });
    // branch-tolerant mocks: legacy update + bound updateMany + post-read
    mockDb.followUpReminder.update.mockResolvedValue({ id: 'rem_1', leadId: 'lead_1', completed: true });
    mockDb.followUpReminder.updateMany.mockResolvedValue({ count: 1 });
    mockDb.followUpReminder.findFirst.mockResolvedValue({ id: 'rem_1', leadId: 'lead_1', completed: true });
    mockDb.lead.update.mockResolvedValue({ id: 'lead_1' });
    const res = await PATCH_REMINDER(
      req('PATCH', 'http://localhost:3000/api/leads/lead_1/reminders', { reminderId: 'rem_1' }),
      ctx({ id: 'lead_1' })
    );
    expect(res.status).toBe(200);
    if (mockDb.followUpReminder.updateMany.mock.calls.length > 0) {
      // mega-swarm contract: the child write itself carries the parent scope
      expect(mockDb.followUpReminder.updateMany.mock.calls[0][0].where).toEqual({
        id: 'rem_1',
        leadId: 'lead_1',
      });
    } else {
      // current-tree contract: post-write defense-in-depth check
      expect(mockDb.followUpReminder.update).toHaveBeenCalled();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// NOTIFICATIONS — PATCH /api/notifications/[id]
// ═══════════════════════════════════════════════════════════════════
describe('notifications/[id] PATCH — userId-scoped notification write', () => {
  it('wrong user: foreign notification → 404, no unscoped write', async () => {
    mockDb.notification.findFirst.mockResolvedValue(null);
    mockDb.notification.updateMany.mockResolvedValue({ count: 0 });
    const res = await PATCH_NOTIFICATION(
      req('PATCH', 'http://localhost:3000/api/notifications/notif_1', { read: true }),
      ctx({ id: 'notif_1' })
    );
    expect(res.status).toBe(404);
    // Any write must carry the ownership filter
    if (mockDb.notification.findFirst.mock.calls.length > 0) {
      expect(mockDb.notification.findFirst.mock.calls[0][0].where).toEqual({
        id: 'notif_1',
        userId: OWNER,
      });
    }
    if (mockDb.notification.updateMany.mock.calls.length > 0) {
      expect(mockDb.notification.updateMany.mock.calls[0][0].where).toEqual({
        id: 'notif_1',
        userId: OWNER,
      });
    }
    expect(mockDb.notification.update).not.toHaveBeenCalled();
  });

  it('valid owner: notification marked read', async () => {
    mockDb.notification.findFirst.mockResolvedValue({ id: 'notif_1', userId: OWNER });
    mockDb.notification.updateMany.mockResolvedValue({ count: 1 });
    mockDb.notification.update.mockResolvedValue({ id: 'notif_1', read: true });
    mockDb.notification.count.mockResolvedValue(0);
    const res = await PATCH_NOTIFICATION(
      req('PATCH', 'http://localhost:3000/api/notifications/notif_1', { read: true }),
      ctx({ id: 'notif_1' })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════
// API KEYS — DELETE /api/settings/api-keys/[id]
// ═══════════════════════════════════════════════════════════════════
describe('settings/api-keys/[id] DELETE — key ownership', () => {
  it('wrong user: foreign key lookup is userId-scoped — rejected, nothing deleted', async () => {
    mockDb.apiKey.findFirst.mockResolvedValue(null); // real DB: no match for foreign owner
    const res = await DELETE_API_KEY(
      req('DELETE', 'http://localhost:3000/api/settings/api-keys/key_1'),
      ctx({ id: 'key_1' })
    );
    expect(res.status).not.toBe(200);
    expect(mockDb.apiKey.findFirst.mock.calls[0][0].where).toEqual({
      id: 'key_1',
      userId: OWNER,
    });
    expect(mockDb.apiKey.delete).not.toHaveBeenCalled();
  });

  it('valid owner: key deleted (audit in same transaction)', async () => {
    mockDb.apiKey.findFirst.mockResolvedValue({
      id: 'key_1', userId: OWNER, name: 'CI', keyPrefix: 'aq_live_x', status: 'active',
      environment: 'live',
    });
    mockDb.apiKey.delete.mockResolvedValue({ id: 'key_1' });
    mockDb.auditLog.create.mockResolvedValue({ id: 'audit_1' });
    const res = await DELETE_API_KEY(
      req('DELETE', 'http://localhost:3000/api/settings/api-keys/key_1'),
      ctx({ id: 'key_1' })
    );
    expect(res.status).toBe(200);
    expect(mockDb.apiKey.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'key_1' } })
    );
  });
});

// ═══════════════════════════════════════════════════════════════════
// WEBHOOKS — POST /api/workflows/webhook/[id] (signed inbound trigger)
// ═══════════════════════════════════════════════════════════════════
describe('workflows/webhook/[id] POST — signed trigger only', () => {
  const workflow = (secret?: string) => ({
    id: 'wf_1',
    userId: OTHER, // webhook workflows belong to another tenant by design
    status: 'active',
    triggerType: 'webhook',
    triggerConfig: JSON.stringify(secret ? { webhookSecret: secret } : {}),
  });

  it('unknown/foreign workflow id → 404, never executed', async () => {
    mockDb.workflowDefinition.findFirst.mockResolvedValue(null);
    const res = await POST_WEBHOOK(
      req('POST', 'http://localhost:3000/api/workflows/webhook/wf_1', { hello: 1 }),
      ctx({ id: 'wf_1' })
    );
    expect(res.status).toBe(404);
    const { executeWorkflow } = await import('@/lib/workflow-engine');
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('workflow without a configured secret → 403 (fail closed)', async () => {
    mockDb.workflowDefinition.findFirst.mockResolvedValue(workflow());
    const res = await POST_WEBHOOK(
      req('POST', 'http://localhost:3000/api/workflows/webhook/wf_1', { hello: 1 }),
      ctx({ id: 'wf_1' })
    );
    expect(res.status).toBe(403);
    const { executeWorkflow } = await import('@/lib/workflow-engine');
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('invalid signature → 401, never executed', async () => {
    mockDb.workflowDefinition.findFirst.mockResolvedValue(workflow('sekrit'));
    const res = await POST_WEBHOOK(
      req('POST', 'http://localhost:3000/api/workflows/webhook/wf_1', { hello: 1 }),
      ctx({ id: 'wf_1' })
    );
    expect(res.status).toBe(401);
    const { executeWorkflow } = await import('@/lib/workflow-engine');
    expect(executeWorkflow).not.toHaveBeenCalled();
  });

  it('valid HMAC signature → 202 and execution under the workflow owner', async () => {
    const secret = 'sekrit';
    mockDb.workflowDefinition.findFirst.mockResolvedValue(workflow(secret));
    const body = JSON.stringify({ hello: 1 });
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    const res = await POST_WEBHOOK(
      req('POST', 'http://localhost:3000/api/workflows/webhook/wf_1', body, {
        'content-type': 'application/json',
        'x-webhook-signature': `sha256=${sig}`,
      }),
      ctx({ id: 'wf_1' })
    );
    expect(res.status).toBe(202);
    const { executeWorkflow } = await import('@/lib/workflow-engine');
    expect(executeWorkflow).toHaveBeenCalledWith(
      'wf_1',
      OTHER,
      expect.objectContaining({ eventType: 'webhook' }),
      expect.stringContaining('webhook_wf_1_')
    );
  });
});

// ═══════════════════════════════════════════════════════════════════
// KNOWLEDGE-BASE DOCUMENTS — GET /api/ai/rag/context
// ═══════════════════════════════════════════════════════════════════
describe('ai/rag/context GET — file contexts scoped to caller', () => {
  it('wrong user: contexts are fetched with the caller userId filter (foreign docs invisible)', async () => {
    // getFileContext resolves the lead through the OWNER-SCOPED
    // resolveLeadForExecution (id + userId + isActive + not deleted)
    // BEFORE the caller-filtered findMany — model the caller's own lead.
    mockDb.lead.findFirst.mockResolvedValue({
      id: 'lead_1', userId: OWNER, orgId: null, isActive: true, deletedAt: null,
    });
    mockDb.fileContext.findMany.mockResolvedValue([]);
    const res = await GET_RAG_CONTEXT(
      req('GET', 'http://localhost:3000/api/ai/rag/context?leadId=lead_1')
    );
    expect(res.status).toBe(200);
    expect(mockDb.fileContext.findMany.mock.calls[0][0].where).toEqual({
      leadId: 'lead_1',
      userId: OWNER,
    });
  });

  it('valid owner: own contexts listed', async () => {
    mockDb.lead.findFirst.mockResolvedValue({
      id: 'lead_1', userId: OWNER, orgId: null, isActive: true, deletedAt: null,
    });
    mockDb.fileContext.findMany.mockResolvedValue([
      { id: 'fc_1', leadId: 'lead_1', userId: OWNER, fileName: 'notes.txt' },
    ]);
    const res = await GET_RAG_CONTEXT(
      req('GET', 'http://localhost:3000/api/ai/rag/context?leadId=lead_1')
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
  });

  it('missing leadId → 400', async () => {
    const res = await GET_RAG_CONTEXT(
      req('GET', 'http://localhost:3000/api/ai/rag/context')
    );
    expect(res.status).toBe(400);
  });
});

// ═══════════════════════════════════════════════════════════════════
// CONVERSATIONS — GET /api/messages/[id]
// ═══════════════════════════════════════════════════════════════════
describe('messages/[id] GET — conversation ownership via parent lead', () => {
  it('missing conversation → 404 (no enumeration signal)', async () => {
    mockDb.conversation.findUnique.mockResolvedValue(null);
    const res = await GET_CONVERSATION(
      req('GET', 'http://localhost:3000/api/messages/conv_1'),
      ctx({ id: 'conv_1' })
    );
    expect(res.status).toBe(404);
  });

  it('wrong user: conversation on a foreign lead → 404, not 200', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      id: 'conv_1',
      lead: { id: 'lead_1', userId: OTHER },
      messages: [],
    });
    const res = await GET_CONVERSATION(
      req('GET', 'http://localhost:3000/api/messages/conv_1'),
      ctx({ id: 'conv_1' })
    );
    expect(res.status).toBe(404);
  });

  it('valid owner: conversation with messages returned', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      id: 'conv_1',
      lead: {
        id: 'lead_1', userId: OWNER, businessName: 'Acme', ownerName: 'Ann',
        email: 'a@acme.com', phone: null, whatsapp: null,
      },
      messages: [{ id: 'm_1', content: 'hi' }],
      status: 'active',
      channel: 'email',
      createdAt: new Date(),
      updatedAt: new Date(),
      lastMessageAt: new Date(),
    });
    const res = await GET_CONVERSATION(
      req('GET', 'http://localhost:3000/api/messages/conv_1'),
      ctx({ id: 'conv_1' })
    );
    expect(res.status).toBe(200);
  });
});

// ═══════════════════════════════════════════════════════════════════
// AGENT APPROVALS — GET /api/agents/[id]/approvals (W1-B fix)
// ═══════════════════════════════════════════════════════════════════
describe('agents/[id]/approvals GET — parent-agent ownership (IDOR fix)', () => {
  it('wrong user: foreign agent → 404 and approvals are never even listed', async () => {
    mockDb.agent.findFirst.mockResolvedValue(null); // real DB: no match for foreign owner
    const res = await GET_AGENT_APPROVALS(
      req('GET', 'http://localhost:3000/api/agents/agent_1/approvals'),
      ctx({ id: 'agent_1' })
    );
    expect(res.status).toBe(404);
    expect(mockDb.agent.findFirst.mock.calls[0][0].where).toEqual({
      id: 'agent_1',
      userId: OWNER,
    });
    expect(mockDb.agentApproval.findMany).not.toHaveBeenCalled();
  });

  it('valid owner: pending approvals listed, scoped to the caller', async () => {
    mockDb.agent.findFirst.mockResolvedValue({ id: 'agent_1' });
    mockDb.agentApproval.findMany.mockResolvedValue([
      { id: 'ap_1', agentId: 'agent_1', userId: OWNER, status: 'requested' },
    ]);
    const res = await GET_AGENT_APPROVALS(
      req('GET', 'http://localhost:3000/api/agents/agent_1/approvals'),
      ctx({ id: 'agent_1' })
    );
    expect(res.status).toBe(200);
    const where = mockDb.agentApproval.findMany.mock.calls[0][0].where;
    expect(where.agentId).toBe('agent_1');
    expect(where.userId).toBe(OWNER);
    const data = await res.json();
    expect(data.total).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════
// Cross-workspace matrix on the shared lead-access rule
// (canUserAccessLead — the canonical helper used by every lead child op)
// ═══════════════════════════════════════════════════════════════════
describe('cross-workspace lead access matrix (canUserAccessLead)', () => {
  it('same non-null org grants access; null org never matches null org', async () => {
    mockUser = { id: 'user_ws_a', orgId: 'org_a', plan: 'pro', role: 'member' };
    // Same org, different owner → allowed (workspace membership)
    mockDb.lead.findUnique.mockResolvedValue({ id: 'lead_1', userId: OTHER, orgId: 'org_a' });
    mockDb.deal.findMany.mockResolvedValue([]);
    const sameOrg = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_1/deals'),
      ctx({ id: 'lead_1' })
    );
    expect(sameOrg.status).toBe(200);

    // Different org → denied
    mockUser = FOREIGN_ORG_USER;
    mockDb.deal.findMany.mockClear();
    mockDb.lead.findUnique.mockResolvedValue({ id: 'lead_1', userId: OTHER, orgId: 'org_a' });
    const diffOrg = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_1/deals'),
      ctx({ id: 'lead_1' })
    );
    expect(diffOrg.status).toBe(403);
    expect(mockDb.deal.findMany).not.toHaveBeenCalled();

    // Solo caller (null org) vs org-bound lead → denied
    mockUser = WRONG_USER;
    const soloVsOrg = await GET_LEAD_DEALS(
      req('GET', 'http://localhost:3000/api/leads/lead_1/deals'),
      ctx({ id: 'lead_1' })
    );
    expect(soloVsOrg.status).toBe(403);
    expect(mockDb.deal.findMany).not.toHaveBeenCalled();
  });
});
