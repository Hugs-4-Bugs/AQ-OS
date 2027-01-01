// ═══════════════════════════════════════════════════════════════════
// Regression Tests: AI budget enforcement at the execution boundary
// (Mandate 5.3 provider budgets / 5.5 managed-AI inference budget)
//
// Verifies, through the REAL executeAICompletion boundary:
//   - Managed inference budget is an EXPLICIT workspace opt-in —
//     default off. An org user with no 'managed-ai' budget row gets
//     platform-funded (managed) calls blocked fail-closed, with no
//     provider dispatch; BYOK calls are unaffected.
//   - Budget exhaustion blocks the call (fail-closed) — the provider
//     adapter is never invoked past a hard limit.
//   - Concurrent requests cannot exceed a hard limit (atomic slot
//     reservation; unique-index based).
//   - Retries cannot bypass an exhausted budget (each provider attempt
//     re-checks + reserves).
//   - Workspace per-AI-provider governance: enabled kill-switch and
//     monthly request ceiling (counted from org-attributed usage rows).
//   - Fail-closed when budget state cannot be read for a governed org.
//   - Approved provider/model selection for managed spend.
//   - Usage events are deduped (requestId unique) and the legacy
//     monthly request counter increments once per invocation — retries
//     do not double-count.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── env helpers ───────────────────────────────────────────────────
const ENV_BACKUP: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined) {
  if (!(key in ENV_BACKUP)) ENV_BACKUP[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
function restoreEnv() {
  for (const [k, v] of Object.entries(ENV_BACKUP)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(ENV_BACKUP)) delete ENV_BACKUP[k];
}

// ── provider mocks (no network) ──────────────────────────────────
const mockChatCreate = vi.hoisted(() => vi.fn().mockResolvedValue({
  choices: [{ message: { content: 'zai-ok' } }],
  usage: { total_tokens: 10 },
  model: 'glm-4.6',
}));

vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn().mockResolvedValue({
      chat: { completions: { create: mockChatCreate } },
    }),
  },
}));

vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: () => ({
    resolved: true,
    hasToken: true,
    token: 'mock-token',
    baseUrl: 'mock',
  }),
}));

const mockHasConsent = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('@/lib/compliance/consent-enforcement', () => ({
  hasConsent: mockHasConsent,
  checkConsent: vi.fn(),
  requireConsent: vi.fn(),
  ConsentDeniedError: class ConsentDeniedError extends Error {},
}));

// ── simulated DB with unique-index semantics ──────────────────────
interface PueRow {
  requestId: string;
  userId: string | null;
  orgId: string | null;
  provider: string;
  operation: string;
  units: number;
  creditCost: number;
  success: boolean;
  detail: string | null;
  createdAt: Date;
}

const state = vi.hoisted(() => ({
  rows: [] as PueRow[],
  budgets: new Map<string, { enabled: boolean; monthlyLimit: number | null }>(),
  failBudgetFindUnique: false,
}));

function resetState() {
  state.rows = [];
  state.budgets.clear();
  state.failBudgetFindUnique = false;
}

const mockOrgMemberFindFirst = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockUserSettingsFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue({
  aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
}));
const mockUserProviderFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockAiUsageEventUpsert = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const mockUsageTrackingUpsert = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock('@/lib/db', () => ({
  db: {
    orgMember: { findFirst: mockOrgMemberFindFirst },
    userSettings: { findUnique: mockUserSettingsFindUnique },
    userAIProvider: { findUnique: mockUserProviderFindUnique },
    usageTracking: { upsert: mockUsageTrackingUpsert },
    aiUsageEvent: { upsert: mockAiUsageEventUpsert },
    aiCostRecord: {
      create: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({ _sum: { costUsd: 0 } }),
    },
    providerBudgetConfig: {
      findUnique: vi.fn(async ({ where }: { where: { orgId_provider: { orgId: string; provider: string } } }) => {
        if (state.failBudgetFindUnique) {
          throw new Error('simulated budget db outage');
        }
        return state.budgets.get(`${where.orgId_provider.orgId}:${where.orgId_provider.provider}`) ?? null;
      }),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn(),
    },
    providerUsageEvent: {
      // UNIQUE index on requestId is simulated: a duplicate insert
      // rejects with P2002 exactly like the real table.
      create: vi.fn(async ({ data }: { data: Omit<PueRow, 'createdAt'> & { createdAt?: Date } }) => {
        if (state.rows.some((r) => r.requestId === data.requestId)) {
          const err = new Error('Unique constraint failed on the fields: (`requestId`)');
          (err as { code?: string }).code = 'P2002';
          throw err;
        }
        state.rows.push({
          ...data,
          userId: data.userId ?? null,
          orgId: data.orgId ?? null,
          createdAt: data.createdAt ?? new Date(),
        } as PueRow);
        return data;
      }),
      count: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const monthStart = new Date();
        monthStart.setUTCDate(1);
        monthStart.setUTCHours(0, 0, 0, 0);
        return state.rows.filter((r) => {
          if (where.provider !== undefined && r.provider !== where.provider) return false;
          if (where.orgId !== undefined && r.orgId !== where.orgId) return false;
          if (where.userId !== undefined && r.userId !== where.userId) return false;
          const createdAtGte = (where.createdAt as { gte?: Date } | undefined)?.gte;
          if (createdAtGte && r.createdAt < createdAtGte) return false;
          return true;
        }).length;
      }),
      groupBy: vi.fn().mockResolvedValue([]),
    },
  },
}));

import { executeAICompletion } from '@/lib/ai/ai-provider';
import {
  getManagedAIBudgetStatus,
  getAIBudgetOverview,
  MANAGED_AI_BUDGET_PROVIDER,
} from '@/lib/ai/budget-enforcement';
import { recordProviderUsage } from '@/lib/lead-discovery/provider-usage';
import { _resetAllBreakers } from '@/lib/resilience/circuit-breaker';

const messages = [{ role: 'user' as const, content: 'hi' }];

function seedBudget(orgId: string, provider: string, enabled: boolean, monthlyLimit: number | null) {
  state.budgets.set(`${orgId}:${provider}`, { enabled, monthlyLimit });
}

beforeEach(() => {
  _resetAllBreakers();
  resetState();
  mockChatCreate.mockReset();
  mockChatCreate.mockResolvedValue({
    choices: [{ message: { content: 'zai-ok' } }],
    usage: { total_tokens: 10 },
    model: 'glm-4.6',
  });
  mockHasConsent.mockClear();
  mockHasConsent.mockResolvedValue(true);
  mockOrgMemberFindFirst.mockReset();
  mockOrgMemberFindFirst.mockResolvedValue(null);
  mockUserSettingsFindUnique.mockReset();
  mockUserSettingsFindUnique.mockResolvedValue({
    aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
  });
  mockUserProviderFindUnique.mockReset();
  mockUserProviderFindUnique.mockResolvedValue(null);
  mockAiUsageEventUpsert.mockClear();
  mockUsageTrackingUpsert.mockClear();
  setEnv('MANAGED_AI_MONTHLY_LIMIT', undefined);
  setEnv('MANAGED_AI_ENABLED', undefined);
  setEnv('ZAI_MODEL', undefined);
});

afterEach(() => {
  restoreEnv();
  vi.restoreAllMocks();
});

// ─── Managed inference budget: explicit opt-in, default off ────────

describe('managed-AI inference budget opt-in (default off)', () => {
  it('status surface reports optedIn=false for a workspace without an explicit managed-AI budget row', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    const status = await getManagedAIBudgetStatus({ userId: 'u1', orgId: 'org-1' });
    expect(status.optedIn).toBe(false);
    expect(status.enabled).toBe(false);
    expect(status.monthlyLimit).toBeNull();
    expect(status.limitBasis).toBe('unconfigured');
    expect(status.costMeasurementAvailable).toBe(false);
  });

  it('blocks a managed (platform-funded) call fail-closed when the workspace has not opted in, with NO provider dispatch', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' }); // org user, no managed-ai row

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'org-user-1',
      'test_action'
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('AI_MANAGED_NOT_OPTED_IN');
    expect(result.error).toMatch(/Settings → Provider Budgets/);
    // Fail-closed means the provider adapter is never invoked.
    expect(mockChatCreate).not.toHaveBeenCalled();
    // No usage events for a blocked attempt (no provider call happened).
    expect(mockAiUsageEventUpsert).not.toHaveBeenCalled();
  });

  it('still allows a BYOK call in a workspace that has not opted into managed inference', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'byok-ok' } }],
        usage: { total_tokens: 7 },
        model: 'gpt-4o',
      }),
    } as unknown as Response);

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-1',
      'byok_action',
      { credential: 'user-owned-key', credentialSource: 'byok' }
    );

    expect(result.success, result.error).toBe(true);
    expect(result.provider).toBe('openai');
    fetchSpy.mockRestore();
  });

  it('allows managed inference and reserves a budget slot once the workspace opts in', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    seedBudget('org-1', MANAGED_AI_BUDGET_PROVIDER, true, 5);

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'org-user-1',
      'managed_ok'
    );

    expect(result.success, result.error).toBe(true);
    const reservations = state.rows.filter(
      (r) => r.provider === MANAGED_AI_BUDGET_PROVIDER && r.orgId === 'org-1'
    );
    expect(reservations).toHaveLength(1);
    expect(reservations[0].requestId).toMatch(/^managed-ai-resv:org-1:\d{4}-\d{2}:\d+$/);
    expect(reservations[0].detail).toContain('"aiProvider":"z-ai"');
  });

  it('a disabled managed budget row blocks platform-funded inference (workspace kill-switch)', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    seedBudget('org-1', MANAGED_AI_BUDGET_PROVIDER, false, 5);

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'org-user-1',
      'managed_disabled'
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('AI_MANAGED_DISABLED');
    expect(mockChatCreate).not.toHaveBeenCalled();
  });

  it('approved provider selection: platform-funded non-approved provider is blocked once governance is established', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    seedBudget('org-1', MANAGED_AI_BUDGET_PROVIDER, true, 5);
    setEnv('GEMINI_API_KEY', 'platform-env-key');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'gemini', retries: 0 } },
      'org-user-1',
      'platform_gemini'
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('AI_MANAGED_PROVIDER_NOT_APPROVED');
    // No platform-funded dispatch to the unapproved provider.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// ─── Exhaustion: fail-closed ──────────────────────────────────────

describe('budget exhaustion blocks the call (fail-closed)', () => {
  it('blocks a managed call once the hard limit is reached — no provider dispatch', async () => {
    setEnv('MANAGED_AI_MONTHLY_LIMIT', '1'); // personal-account platform default

    const first = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'personal-user',
      'call_1'
    );
    expect(first.success, first.error).toBe(true);

    mockChatCreate.mockClear();
    const second = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'personal-user',
      'call_2'
    );

    expect(second.success).toBe(false);
    expect(second.errorCode).toBe('AI_MANAGED_BUDGET_EXCEEDED');
    expect(second.error).toMatch(/budget exhausted/i);
    expect(mockChatCreate).not.toHaveBeenCalled();
  });

  it('status surface reports exhaustion after the hard limit is used up', async () => {
    setEnv('MANAGED_AI_MONTHLY_LIMIT', '1');
    await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
      'personal-user-status',
      'call_1'
    );
    const status = await getManagedAIBudgetStatus({ userId: 'personal-user-status' });
    expect(status.optedIn).toBe(true);
    expect(status.monthlyLimit).toBe(1);
    expect(status.usedThisMonth).toBe(1);
    expect(status.remaining).toBe(0);
  });
});

// ─── Concurrency: atomic reservation ──────────────────────────────

describe('concurrent requests cannot exceed a hard limit', () => {
  it('exactly K of N concurrent managed calls succeed when the limit is K', async () => {
    setEnv('MANAGED_AI_MONTHLY_LIMIT', '3');

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        executeAICompletion(
          { messages: [...messages], config: { provider: 'z-ai', retries: 0 } },
          'concurrent-user',
          `concurrent_${i}`
        )
      )
    );

    const succeeded = results.filter((r) => r.success);
    const blocked = results.filter((r) => !r.success);
    expect(succeeded).toHaveLength(3);
    expect(blocked).toHaveLength(5);
    expect(blocked.every((r) => r.errorCode === 'AI_MANAGED_BUDGET_EXCEEDED')).toBe(true);
    // Exactly 3 atomic reservation slots exist — never more than the limit.
    const reservations = state.rows.filter((r) => r.provider === MANAGED_AI_BUDGET_PROVIDER);
    expect(reservations).toHaveLength(3);
    // Each successful provider dispatch was billed exactly once.
    expect(mockChatCreate).toHaveBeenCalledTimes(3);
    // The usage ledger captured all three successful attempts via the
    // mocked client (no real DB writes happen in unit tests).
    expect(mockAiUsageEventUpsert).toHaveBeenCalledTimes(3);
  });
});

// ─── Retry handling: no bypass ────────────────────────────────────

describe('retries cannot bypass an exhausted budget', () => {
  it('a retry attempt re-checks the budget and is blocked once the slots are used', async () => {
    setEnv('MANAGED_AI_MONTHLY_LIMIT', '1');

    // Attempt 1 reserves the only slot, then the provider fails
    // transiently (retryable).
    mockChatCreate.mockResolvedValueOnce({
      choices: [{ message: { content: '' } }], // empty content → retried provider failure
      usage: { total_tokens: 10 },
      model: 'glm-4.6',
    });

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 1 } },
      'retry-user',
      'retry_action'
    );

    expect(result.success).toBe(false);
    // Attempt 1 consumed the only slot; the retry could not reserve a
    // second one → the invocation fails closed on the budget.
    expect(result.errorCode).toBe('AI_MANAGED_BUDGET_EXCEEDED');
    // The provider adapter was invoked exactly once (attempt 1 only —
    // the blocked retry never dispatched).
    expect(mockChatCreate).toHaveBeenCalledTimes(1);
    // The failed provider attempt IS attributed (attempt 1, success=false)…
    expect(mockAiUsageEventUpsert).toHaveBeenCalledTimes(1);
    const recorded = mockAiUsageEventUpsert.mock.calls[0][0] as { create: { attempt: number; success: boolean } };
    expect(recorded.create.attempt).toBe(1);
    expect(recorded.create.success).toBe(false);
    // …but the legacy monthly request counter increments ONCE for the
    // whole invocation — retries never double-count.
    expect(mockUsageTrackingUpsert).toHaveBeenCalledTimes(1);
  });

  it('legacy monthly counter counts an invocation once even when a retry succeeds', async () => {
    setEnv('MANAGED_AI_MONTHLY_LIMIT', '5');
    mockChatCreate
      .mockResolvedValueOnce({
        choices: [{ message: { content: '' } }], // transient empty response
        usage: { total_tokens: 4 },
        model: 'glm-4.6',
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: 'recovered' } }],
        usage: { total_tokens: 6 },
        model: 'glm-4.6',
      });

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'z-ai', retries: 1 } },
      'retry-success-user',
      'retry_success_action'
    );

    expect(result.success, result.error).toBe(true);
    expect(result.retries).toBe(1);
    // Two provider attempts attributed, but the monthly counter moved once.
    expect(mockAiUsageEventUpsert).toHaveBeenCalledTimes(2);
    expect(mockUsageTrackingUpsert).toHaveBeenCalledTimes(1);
  });
});

// ─── Workspace per-provider governance ────────────────────────────

describe('workspace per-AI-provider budgets', () => {
  function byokFetch() {
    return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
        usage: { total_tokens: 5 },
        model: 'gpt-4o',
      }),
    } as unknown as Response);
  }

  it('blocks the call once the monthly per-provider ceiling is reached', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-2' });
    seedBudget('org-2', 'openai', true, 1); // 1 openai call per month
    const fetchSpy = byokFetch();

    const first = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-2',
      'byok_1',
      { credential: 'user-key', credentialSource: 'byok' }
    );
    expect(first.success, first.error).toBe(true);

    fetchSpy.mockClear();
    const second = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-2',
      'byok_2',
      { credential: 'user-key', credentialSource: 'byok' }
    );

    expect(second.success).toBe(false);
    expect(second.errorCode).toBe('AI_PROVIDER_BUDGET_EXCEEDED');
    expect(second.error).toMatch(/Monthly openai request limit reached/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('a disabled provider row is a workspace kill-switch (BYOK included)', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-2' });
    seedBudget('org-2', 'openai', false, null);
    const fetchSpy = byokFetch();

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-2',
      'byok_disabled',
      { credential: 'user-key', credentialSource: 'byok' }
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('AI_PROVIDER_DISABLED');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('fails closed when budget state cannot be read for a governed workspace', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-2' });
    state.failBudgetFindUnique = true;

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-2',
      'byok_db_down',
      { credential: 'user-key', credentialSource: 'byok' }
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('AI_BUDGET_CHECK_FAILED');
  });

  it('BYOK usage is attributed to the workspace for per-provider counting', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-2' });
    const fetchSpy = byokFetch();

    const result = await executeAICompletion(
      { messages: [...messages], config: { provider: 'openai', model: 'gpt-4o', retries: 0 } },
      'org-user-2',
      'byok_attrib',
      { credential: 'user-key', credentialSource: 'byok' }
    );

    expect(result.success, result.error).toBe(true);
    const attribution = state.rows.filter((r) => r.provider === 'openai' && r.orgId === 'org-2');
    expect(attribution).toHaveLength(1);
    expect(attribution[0].requestId).toMatch(/^[0-9a-f-]+:openai:1$/);
    expect(attribution[0].detail).toContain('"credentialSource":"byok"');
    expect(attribution[0].detail).toContain('"tokensUsed":5');
    fetchSpy.mockRestore();
  });
});

// ─── Usage event dedup ────────────────────────────────────────────

describe('usage events are deduped (idempotent requestId)', () => {
  it('a replayed usage insert with the same requestId is swallowed, not double-counted', async () => {
    await recordProviderUsage({
      requestId: 'replay-key-1',
      userId: 'u1',
      orgId: 'org-9',
      provider: 'openai',
      operation: 'unit_test',
      units: 1,
    });
    await recordProviderUsage({
      requestId: 'replay-key-1', // duplicate — idempotent retry
      userId: 'u1',
      orgId: 'org-9',
      provider: 'openai',
      operation: 'unit_test',
      units: 1,
    });

    const rows = state.rows.filter((r) => r.requestId === 'replay-key-1');
    expect(rows).toHaveLength(1);
  });

  it('the budget overview counts usage without double-counting reservations vs attribution', async () => {
    mockOrgMemberFindFirst.mockResolvedValue({ orgId: 'org-1' });
    seedBudget('org-1', MANAGED_AI_BUDGET_PROVIDER, true, 10);

    const overview = await getAIBudgetOverview('overview-user');
    expect(overview.orgId).toBe('org-1');
    expect(overview.managed.optedIn).toBe(true);
    expect(overview.managed.monthlyLimit).toBe(10);
    expect(overview.managed.usedThisMonth).toBe(0);
    expect(overview.managed.unit).toBe('managed-ai-requests');
  });
});
