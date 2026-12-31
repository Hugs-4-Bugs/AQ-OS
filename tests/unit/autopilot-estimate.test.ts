// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Autopilot Consumption Estimate (NEW-10, #253)
// ═══════════════════════════════════════════════════════════════════
// Covers: the estimate math MIRRORS the runner's pre-flight formula
// (same imported constants, known config → known numbers), the
// min/expected/max bounds, sufficiency/shortfall logic reusing the same
// checkCreditSufficiency calls, currentBalance delegation, the honest
// notAvailable for provider spend, the no-auto-charge statement, tenant
// scoping (where clauses asserted via mock args), and route-level role
// gating (a workspace member can view their own estimate; the
// unauthenticated request is rejected).
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// Fully mocked db — the estimate service must scope every query.
vi.mock('@/lib/db', () => ({
  db: {
    autopilotWorkflow: { findFirst: vi.fn() },
    workflowDefinition: { findFirst: vi.fn() },
  },
}));

// Partial mock: the enforced cost constants stay REAL; only the two
// service functions the estimate delegates to are controlled (same
// pattern as billing-credit-transparency.test.ts).
vi.mock('@/lib/credit-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/credit-service')>();
  return {
    ...actual,
    getCreditBalance: vi.fn(),
    checkCreditSufficiency: vi.fn(),
  };
});

// Mocked auth module with a controllable getAuthUser — the REAL
// auth-middleware pipeline (getAuthUser → 401/handler) is exercised
// end-to-end for the route tests (admin-billing-routes.test.ts pattern).
type MockedAuthModule = typeof import('@/lib/auth') & {
  __mockGetAuthUser: ReturnType<typeof vi.fn>;
};
vi.mock('@/lib/auth', () => {
  const mockGetAuthUser = vi.fn().mockResolvedValue(null);
  return {
    getAuthUser: mockGetAuthUser,
    __mockGetAuthUser: mockGetAuthUser,
    AuthError: class AuthError extends Error {
      statusCode: number;
      constructor(message: string, statusCode = 401) {
        super(message);
        this.name = 'AuthError';
        this.statusCode = statusCode;
      }
    },
  };
});

import { db } from '@/lib/db';
import {
  CREDIT_COSTS as ENFORCED_CREDIT_COSTS,
  getCreditBalance as serviceGetCreditBalance,
  checkCreditSufficiency,
} from '@/lib/credit-service';
import {
  WORKFLOW_ACTION_CREDIT_COSTS,
  getWorkflowActionCost,
  type WorkflowActionType,
} from '@/lib/credit-costs';
import { WORKFLOW_EXECUTION_FEE_CREDITS } from '@/lib/workflow-credits';
import { AUTOPILOT_DISCOVERY_BATCH } from '@/lib/autopilot/constants';
import { MAX_COUNTRIES_PER_JOB } from '@/lib/lead-discovery/normalization';
import { NO_AUTO_CHARGE_STATEMENT } from '@/lib/billing/plan-transitions';
import { getAutopilotConsumptionEstimate } from '@/lib/billing/autopilot-estimate';
import { GET, POST } from '@/app/api/credits/autopilot-estimate/route';

const mockDbAny = db as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
const mockGetServiceBalance = vi.mocked(serviceGetCreditBalance);
const mockSufficiency = vi.mocked(checkCreditSufficiency);

const SAVED_ROW = {
  id: 'ap1',
  name: 'Dental daily',
  niches: JSON.stringify(['Dental', 'Hospital']),
  geography: JSON.stringify({ city: 'Mumbai' }), // no countries → Worldwide
  workflowId: 'wf1',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDbAny.autopilotWorkflow.findFirst.mockResolvedValue(SAVED_ROW);
  mockDbAny.workflowDefinition.findFirst.mockResolvedValue({
    id: 'wf1',
    name: 'Test WF',
    status: 'active',
  });
  mockGetServiceBalance.mockResolvedValue({
    total: 120,
    monthly: 100,
    rollover: 10,
    addons: 10,
    plan: 'pro',
  });
  mockSufficiency.mockResolvedValue({ sufficient: true, balance: 120, shortfall: 0 });
});

// ── Estimate math mirrors the runner formula ────────────────────────

describe('getAutopilotConsumptionEstimate — math mirrors the runner', () => {
  it('Worldwide config: niches × 1 country group × AUTOPILOT_DISCOVERY_BATCH × lead_discovery', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental', 'Hospital'], geography: {} },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // runner.ts:397-398 — discoveryJobs = niches.length × geoGroups.length
    expect(result.config.discoveryJobs).toBe(2);
    expect(result.config.countryJobGroups).toBe(1);
    expect(result.config.worldwide).toBe(true);
    expect(result.config.countries).toEqual([]);

    // planCredits = 2 jobs × 20 batch × 1 credit = 40
    const expectedPreflight = 2 * AUTOPILOT_DISCOVERY_BATCH * ENFORCED_CREDIT_COSTS.lead_discovery;
    expect(result.discoveryCredits.preflightRequired).toBe(expectedPreflight);
    expect(result.discoveryCredits.preflightRequired).toBe(40); // known numbers
    expect(result.discoveryCredits.maxLeads).toBe(2 * AUTOPILOT_DISCOVERY_BATCH);
    expect(result.discoveryCredits.perLeadCost).toBe(ENFORCED_CREDIT_COSTS.lead_discovery);

    // ONE parent execution per run at most → fee min 0 / expected+max 5.
    expect(result.executionFees.feePerExecution).toBe(WORKFLOW_EXECUTION_FEE_CREDITS);
    expect(result.executionFees.executions).toEqual({ min: 0, expected: 1, max: 1 });
    expect(result.executionFees.min).toBe(0);
    expect(result.executionFees.expected).toBe(WORKFLOW_EXECUTION_FEE_CREDITS);
    expect(result.executionFees.max).toBe(WORKFLOW_EXECUTION_FEE_CREDITS);

    // total = discovery bound + fee bound.
    expect(result.totalEstimate).toEqual({
      min: 0,
      expected: expectedPreflight + WORKFLOW_EXECUTION_FEE_CREDITS,
      max: expectedPreflight + WORKFLOW_EXECUTION_FEE_CREDITS,
    });
    expect(result.totalEstimate.expected).toBe(45); // 40 + 5

    // Line items mirror the same numbers.
    const discovery = result.lineItems.find((li) => li.key === 'lead_discovery')!;
    const fee = result.lineItems.find((li) => li.key === 'workflow_execution')!;
    expect(discovery.max).toBe(40);
    expect(fee.max).toBe(5);
    expect(fee.min).toBe(0);
  });

  it('country fan-out mirrors the runner chunking: ceil(countries / MAX_COUNTRIES_PER_JOB) groups per niche', async () => {
    const countries = Array.from({ length: 25 }, (_, i) => `Country ${i + 1}`);
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: { countries } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.config.worldwide).toBe(false);
    expect(result.config.countryJobGroups).toBe(Math.ceil(25 / MAX_COUNTRIES_PER_JOB));
    expect(result.config.countryJobGroups).toBe(3);
    expect(result.config.discoveryJobs).toBe(3); // 1 niche × 3 groups
    expect(result.discoveryCredits.preflightRequired).toBe(3 * AUTOPILOT_DISCOVERY_BATCH * ENFORCED_CREDIT_COSTS.lead_discovery);
    expect(result.discoveryCredits.preflightRequired).toBe(60);
    expect(result.totalEstimate.expected).toBe(60 + WORKFLOW_EXECUTION_FEE_CREDITS);
  });

  it('≤ MAX_COUNTRIES_PER_JOB selection fans out to exactly ONE group (legacy behavior)', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: { countries: ['India', 'United States'] } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.countryJobGroups).toBe(1);
    expect(result.config.countries.length).toBe(2);
  });

  it('saved config: parses the persisted row exactly like the runner (JSON niches/geography)', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'saved', autopilotId: 'ap1' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.autopilotId).toBe('ap1');
    expect(result.config.autopilotName).toBe('Dental daily');
    expect(result.config.niches).toEqual(['Dental', 'Hospital']);
    // { city: 'Mumbai' } with no countries → Worldwide (runner snapshot rule).
    expect(result.config.worldwide).toBe(true);
    expect(result.discoveryCredits.preflightRequired).toBe(40);
    // The linked workflow eligibility mirrors the runner's pre-execution check.
    expect(result.config.linkedWorkflow).toMatchObject({ id: 'wf1', name: 'Test WF', eligible: true });
  });

  it('legacy single-country geography resolves to one country (runner snapshot rule)', async () => {
    mockDbAny.autopilotWorkflow.findFirst.mockResolvedValue({
      ...SAVED_ROW,
      geography: JSON.stringify({ country: 'India', city: 'Mumbai' }),
      niches: JSON.stringify(['Dental']),
    });
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'saved', autopilotId: 'ap1' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.countries).toEqual(['India']);
    expect(result.config.discoveryJobs).toBe(1);
    expect(result.discoveryCredits.preflightRequired).toBe(20);
  });
});

// ── Tenant scoping ──────────────────────────────────────────────────

describe('getAutopilotConsumptionEstimate — tenant scoping', () => {
  it('loads the saved autopilot scoped to the caller (id + userId), like runAutopilot', async () => {
    await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1', orgId: 'org-9' },
      autopilotConfig: { source: 'saved', autopilotId: 'ap1' },
    });
    expect(mockDbAny.autopilotWorkflow.findFirst.mock.calls[0][0].where).toEqual({
      id: 'ap1',
      userId: 'user-1',
    });
  });

  it('checks the linked workflow scoped to the caller (id + userId), like the runner', async () => {
    await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'saved', autopilotId: 'ap1' },
    });
    expect(mockDbAny.workflowDefinition.findFirst.mock.calls[0][0].where).toEqual({
      id: 'wf1',
      userId: 'user-1',
    });
  });

  it('a row that is not the caller\'s is NOT_FOUND (no cross-user leak)', async () => {
    mockDbAny.autopilotWorkflow.findFirst.mockResolvedValue(null);
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'saved', autopilotId: 'foreign' },
    });
    expect(result).toEqual({
      ok: false,
      code: 'NOT_FOUND',
      error: 'Autopilot not found for this account',
    });
  });

  it('empty niches → VALIDATION (nothing to size)', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: [], geography: {} },
    });
    expect(result).toMatchObject({ ok: false, code: 'VALIDATION' });
  });
});

// ── Balance + sufficiency (same checks the runner pre-flights) ──────

describe('getAutopilotConsumptionEstimate — balance & sufficiency', () => {
  it('calls the SAME checkCreditSufficiency with the runner\'s two pre-flight amounts', async () => {
    const preflight = 2 * AUTOPILOT_DISCOVERY_BATCH * ENFORCED_CREDIT_COSTS.lead_discovery;
    await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental', 'Hospital'], geography: {} },
    });
    expect(mockSufficiency).toHaveBeenCalledTimes(2);
    expect(mockSufficiency.mock.calls[0]).toEqual(['user-1', preflight]);
    expect(mockSufficiency.mock.calls[1]).toEqual(['user-1', WORKFLOW_EXECUTION_FEE_CREDITS]);
  });

  it('currentBalance comes from the credit service (the credit-transparency source)', async () => {
    mockGetServiceBalance.mockResolvedValue({
      total: 77, monthly: 50, rollover: 12, addons: 15, plan: 'starter',
    });
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(mockGetServiceBalance).toHaveBeenCalledWith('user-1');
    expect(result.ok && result.currentBalance).toMatchObject({ total: 77, monthly: 50, rollover: 12, addons: 15, plan: 'starter' });
  });

  it('sufficient when both pre-flight gates pass; shortfall is null', async () => {
    mockSufficiency.mockImplementation(async (_userId: string, amount: number) => ({
      sufficient: 120 >= amount,
      balance: 120,
      shortfall: 120 >= amount ? 0 : amount - 120,
    }));
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(result.ok && result.sufficient).toBe(true);
    expect(result.ok && result.shortfall).toBeNull();
    expect(result.ok && result.requiredForRunnerPreflight).toBe(20);
  });

  it('insufficient discovery credits → sufficient:false with the honest shortfall', async () => {
    // 1 niche Worldwide → pre-flight needs 20; balance 10 → shortfall 10.
    mockSufficiency.mockImplementation(async (_userId: string, amount: number) => ({
      sufficient: 10 >= amount,
      balance: 10,
      shortfall: 10 >= amount ? 0 : amount - 10,
    }));
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(result.ok && result.sufficient).toBe(false);
    expect(result.ok && result.shortfall).toBe(10);
  });

  it('shortfall reports the binding gate (max of the two shortfalls)', async () => {
    mockSufficiency.mockImplementation(async (_userId: string, amount: number) => ({
      sufficient: false,
      balance: 10,
      shortfall: amount === 20 ? 10 : 2, // discovery gate short 10, fee gate short 2
    }));
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(result.ok && result.sufficient).toBe(false);
    expect(result.ok && result.shortfall).toBe(10);
  });
});

// ── Honesty rules ──────────────────────────────────────────────────

describe('getAutopilotConsumptionEstimate — honesty', () => {
  it('provider spend is notAvailable — never estimated', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(result.ok && result.aiProviderSpend.notAvailable).toBe(true);
    const reason = result.ok ? result.aiProviderSpend.reason : '';
    expect(reason).toContain('not knowable');
    expect(reason.toLowerCase()).toContain('estimated');
  });

  it('estimateNote contains the no-auto-charge statement and the no-top-up wording', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.estimateNote).toContain(NO_AUTO_CHARGE_STATEMENT);
    expect(result.estimateNote).toContain('no automatic top-ups');
    expect(result.estimateNote).toContain('pre-run approximation');
    expect(result.estimateNote).toContain('never starts');
    expect(result.noAutoChargeStatement).toBe(NO_AUTO_CHARGE_STATEMENT);
  });

  it('possible action costs are the published table, charged only when executed', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.possibleWorkflowActionCosts).toHaveLength(
      Object.keys(WORKFLOW_ACTION_CREDIT_COSTS).length
    );
    for (const entry of result.possibleWorkflowActionCosts) {
      expect(entry.credits).toBe(getWorkflowActionCost(entry.action as WorkflowActionType));
    }
  });

  it('sources cite the runner formula the estimate mirrors', async () => {
    const result = await getAutopilotConsumptionEstimate({
      actor: { userId: 'user-1' },
      autopilotConfig: { source: 'explicit', niches: ['Dental'], geography: {} },
    });
    expect(result.ok && result.sources.join(' ')).toContain('runner.ts:397-398');
  });
});

// ── Route: GET /api/credits/autopilot-estimate ─────────────────────

function buildGet(url: string): NextRequest {
  return new NextRequest(url, { method: 'GET' });
}

function buildPost(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('GET /api/credits/autopilot-estimate', () => {
  let authModule: MockedAuthModule;

  beforeEach(async () => {
    authModule = (await import('@/lib/auth')) as MockedAuthModule;
  });

  it('requires the autopilotId query param (usage hint, no guess)', async () => {
    authModule.__mockGetAuthUser.mockResolvedValue({ id: 'me-1', role: 'member', orgId: null });
    const res = await GET(buildGet('http://localhost:3000/api/credits/autopilot-estimate'));
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain('autopilotId');
    expect(data.error).toContain('POST { niches, geography }');
  });

  it('unauthenticated → 401 (no estimate for anonymous callers)', async () => {
    authModule.__mockGetAuthUser.mockResolvedValue(null);
    const res = await GET(buildGet('http://localhost:3000/api/credits/autopilot-estimate?autopilotId=ap1'));
    expect(res.status).toBe(401);
  });

  it('a workspace member can view their OWN saved-config estimate (withAuth gating, userId scoping)', async () => {
    authModule.__mockGetAuthUser.mockResolvedValue({
      id: 'me-1',
      email: 'me@test.local',
      role: 'member',
      plan: 'pro',
      orgId: null,
    });
    const res = await GET(buildGet('http://localhost:3000/api/credits/autopilot-estimate?autopilotId=ap1'));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.estimateNote).toContain(NO_AUTO_CHARGE_STATEMENT);
    expect(data.noAutoChargeStatement).toBe(NO_AUTO_CHARGE_STATEMENT);
    // Scoped to the member's userId — never another tenant's row.
    expect(mockDbAny.autopilotWorkflow.findFirst.mock.calls[0][0].where).toEqual({
      id: 'ap1',
      userId: 'me-1',
    });
  });

  it('unknown autopilot → 404 NOT_FOUND with the honest error', async () => {
    authModule.__mockGetAuthUser.mockResolvedValue({ id: 'me-1', role: 'member', orgId: null });
    mockDbAny.autopilotWorkflow.findFirst.mockResolvedValue(null);
    const res = await GET(buildGet('http://localhost:3000/api/credits/autopilot-estimate?autopilotId=missing'));
    expect(res.status).toBe(404);
    const data = await res.json();
    expect(data.code).toBe('NOT_FOUND');
  });
});

// ── Route: POST /api/credits/autopilot-estimate ─────────────────────

describe('POST /api/credits/autopilot-estimate', () => {
  let authModule: MockedAuthModule;

  beforeEach(async () => {
    authModule = (await import('@/lib/auth')) as MockedAuthModule;
    authModule.__mockGetAuthUser.mockResolvedValue({ id: 'me-1', role: 'member', orgId: null });
  });

  it('saved-config case: { autopilotId } → the same estimate as GET', async () => {
    const res = await POST(
      buildPost('http://localhost:3000/api/credits/autopilot-estimate', { autopilotId: 'ap1' })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.config.autopilotId).toBe('ap1');
    expect(data.discoveryCredits.preflightRequired).toBe(40);
  });

  it('pre-config preview case: { niches, geography } validated like the create endpoint', async () => {
    const res = await POST(
      buildPost('http://localhost:3000/api/credits/autopilot-estimate', {
        niches: ['Dental', 'Hospital'],
        geography: { countries: ['India'] },
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(data.config.source).toBe('explicit');
    expect(data.config.countries).toEqual(['India']);
    expect(data.discoveryCredits.preflightRequired).toBe(40);
  });

  it('invalid pre-config (no niches) → 400 VALIDATION with the server\'s message', async () => {
    const res = await POST(
      buildPost('http://localhost:3000/api/credits/autopilot-estimate', {
        niches: [],
        geography: {},
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe('VALIDATION');
    expect(data.error).toContain('At least one niche');
  });

  it('invalid pre-config (unknown country) → 400, never a guessed estimate', async () => {
    const res = await POST(
      buildPost('http://localhost:3000/api/credits/autopilot-estimate', {
        niches: ['Dental'],
        geography: { countries: ['Atlantis'] },
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.code).toBe('VALIDATION');
  });

  it('invalid JSON body → 400', async () => {
    const req = new NextRequest('http://localhost:3000/api/credits/autopilot-estimate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-json{',
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });
});
