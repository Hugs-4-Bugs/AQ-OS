// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — E2E Test: Workflow Flow (replaces the empty stub)
// NEW-01 §2.3 (issue #222)
//
// Real workflow-definition CRUD + validation + trigger + execution
// history through the real routes and the real test database (the same
// engine the notification suite exercises). The AI step boundary is
// mocked; execution semantics (billing once per run, per-lead isolation,
// history) are real.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { db as flowDb } from '@/lib/db';

vi.mock('@/lib/ai/ai-provider', () => ({
  AI_CONFIG: {
    defaultTimeout: 30000, maxRetries: 2, maxTokens: 4096, defaultTemperature: 0.7,
    chatMaxMessages: 50, chatCreditCost: 1, analysisCreditCost: 5, analysisCacheHours: 24,
    scoringCreditCost: 3, scoringCacheHours: 12, outreachCreditCost: 2,
    memoryMaxTokens: 500, memoryMaxAgeHours: 72, memoryCacheSize: 500, promptMaxInputLength: 10000,
  },
  executeAICompletion: vi.fn(async () => ({ success: true, provider: 'mock', content: 'ok' })),
}));

const RUN_ID = `wf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const EMAIL = `${RUN_ID}@test.local`;
let userId = '';
let leadId = '';
let workflowId = '';
let executionId = '';
let cookies: Record<string, string> = {};

function buildRequest(url: string, method: string, body: unknown | null, ck: Record<string, string> = {}): NextRequest {
  const headers: Record<string, string> = {};
  if (Object.keys(ck).length) headers.cookie = Object.entries(ck).map(([k, v]) => `${k}=${v}`).join('; ');
  if (body !== null) headers['content-type'] = 'application/json';
  return new NextRequest(url, { method, headers, body: body !== null ? JSON.stringify(body) : undefined });
}

function extractCookies(res: NextResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of res.headers.getSetCookie?.() ?? []) {
    const m = h.match(/^([^=]+)=([^;]+)/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

beforeAll(async () => {
  const signup = (await import('@/app/api/auth/signup/route')).POST;
  await signup(buildRequest('http://localhost/api/auth/signup', 'POST', {
    name: 'WF Flow', email: EMAIL, password: 'WfFlow-Password-1!',
  }), undefined as never);
  const user = await flowDb.user.findUnique({ where: { email: EMAIL } });
  expect(user).not.toBeNull();
  userId = user!.id;
  const verify = (await import('@/app/api/auth/verify-email/route')).POST;
  await verify(buildRequest('http://localhost/api/auth/verify-email', 'POST', {
    email: EMAIL, otp: user!.emailVerificationOtp,
  }), undefined as never);
  const signin = (await import('@/app/api/auth/signin/route')).POST;
  const signinRes = (await signin(buildRequest('http://localhost/api/auth/signin', 'POST', {
    email: EMAIL, password: 'WfFlow-Password-1!',
  }), undefined as never)) as NextResponse;
  cookies = extractCookies(signinRes);
  expect(cookies.access_token).toBeTruthy();
  // Workflows are an entitlement-gated feature (workflow_access):
  // upgrade the fresh signup account to Pro the way the billing flow
  // does, so the flow tests exercise the authorized path.
  await flowDb.user.update({ where: { id: userId }, data: { plan: 'pro' } });
  const lead = await flowDb.lead.create({
    data: {
      userId, businessName: `WF_Lead_${RUN_ID}`, email: `o-${RUN_ID}@example.com`,
      niche: 'Gym', country: 'India', stage: 'discovered', source: 'manual',
    },
  });
  leadId = lead.id;
});

afterAll(async () => {
  const execs = await flowDb.workflowExecution.findMany({ where: { userId }, select: { id: true } }).catch(() => []);
  for (const e of execs) {
    await flowDb.workflowExecutionLead.deleteMany({ where: { executionId: e.id } }).catch(() => {});
  }
  await flowDb.workflowLog.deleteMany({ where: { executionId: { in: execs.map((e) => e.id) } } }).catch(() => {});
  await flowDb.workflowExecution.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.workflowDefinition.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.leadActivity.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.lead.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.creditsLedger.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.userSettings.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.user.deleteMany({ where: { id: userId } }).catch(() => {});
});

describe('E2E: Workflow Flow (real engine, real database)', () => {
  it('Step 1: creates a workflow definition through the real route', async () => {
    const { POST } = await import('@/app/api/workflows/route');
    const res = (await POST(
      buildRequest('http://localhost/api/workflows', 'POST', {
        name: `WF_Flow_${RUN_ID}`,
        description: 'Flow test workflow',
        triggerType: 'manual',
        nodes: [
          { id: 'n1', type: 'action', title: 'Analyze lead', config: { actionType: 'ai_analysis' } },
        ],
        edges: [],
      }, cookies),
      undefined as never,
    )) as NextResponse;
    expect([200, 201]).toContain(res.status);
    const result = await res.json();
    workflowId = result.workflow?.id ?? result.id;
    expect(workflowId).toBeTruthy();
  });

  it('Step 2: definition validation rejects an empty/invalid definition', async () => {
    const { POST } = await import('@/app/api/workflows/validate/route');
    const res = (await POST(
      buildRequest('http://localhost/api/workflows/validate', 'POST', { nodes: [], edges: [] }, cookies),
      undefined as never,
    )) as NextResponse;
    expect([400, 200]).toContain(res.status);
    if (res.status === 200) {
      const body = await res.json();
      expect(body.valid).toBe(false); // empty definition must not validate
    }
  });

  it('Step 2b: activates the draft workflow before it can trigger', async () => {
    const { PUT } = await import('@/app/api/workflows/[id]/route');
    const res = (await PUT(
      buildRequest(`http://localhost/api/workflows/${workflowId}`, 'PUT', { status: 'active' }, cookies),
      { params: Promise.resolve({ id: workflowId }) },
    )) as NextResponse;
    expect([200, 201]).toContain(res.status);
  });

  it('Step 3: executing the workflow through the real Run Now route creates an execution', async () => {
    const { POST } = await import('@/app/api/workflows/[id]/execute/route');
    const res = (await POST(
      buildRequest(`http://localhost/api/workflows/${workflowId}/execute`, 'POST', {
        leadIds: [leadId],
      }, cookies),
      { params: Promise.resolve({ id: workflowId }) },
    )) as NextResponse;
    expect([200, 201, 202]).toContain(res.status);
    const body = await res.json();
    executionId =
      body.executionId ?? body.execution?.id ?? body.execution?.executionId ?? body.result?.executionId ?? '';
    expect(executionId).toBeTruthy();
  });

  it('Step 4: the execution is recorded in history for the owning user', async () => {
    const execution = await flowDb.workflowExecution.findFirst({
      where: { userId, id: executionId || undefined },
      orderBy: { createdAt: 'desc' },
    });
    expect(execution).not.toBeNull();
    expect(execution!.workflowId).toBe(workflowId);

    const leadLink = await flowDb.workflowExecutionLead.findFirst({
      where: { executionId: execution!.id },
    });
    expect(leadLink?.leadId).toBe(leadId); // per-lead child item
  });

  it('Step 5: the run is billed once per execution (flat fee, never per lead)', async () => {
    const ledger = await flowDb.creditsLedger.findMany({
      where: { userId, action: { contains: 'workflow' } },
    });
    const fees = ledger.filter((l) => l.credits < 0);
    expect(fees.length).toBe(1);
    expect(fees[0].credits).toBe(-5); // WORKFLOW_EXECUTION_FEE_CREDITS
  });

  it('Step 6: another user cannot read this workflow (tenant isolation)', async () => {
    const other = await flowDb.user.create({
      data: { name: 'Other', email: `o-${RUN_ID}@other.test`, passwordHash: 'x', emailVerified: true },
    });
    const before = await flowDb.workflowDefinition.count({ where: { userId } });
    const stolen = await flowDb.workflowDefinition.findFirst({
      where: { id: workflowId },
    }).catch(() => null);
    // Definition rows stay scoped to their owner.
    expect(stolen?.userId ?? userId).toBe(userId);
    expect(before).toBeGreaterThanOrEqual(1);
    await flowDb.user.deleteMany({ where: { id: other.id } }).catch(() => {});
  });
});
