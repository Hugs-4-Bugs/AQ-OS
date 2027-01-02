// ═══════════════════════════════════════════════════════════════════
// Regression Tests: AI consent gate — machine-readable block + one-click
// grant client helper.
//
// Verifies:
//   - isAiConsentErrorMessage matches both consent-block variants
//     ("not granted" and "check failed") and nothing else.
//   - grantAiProcessingConsent posts to the canonical consent API and
//     reports ok / error states.
//   - executeAICompletion fails CLOSED with errorCode
//     AI_CONSENT_REQUIRED when ai_processing consent is missing.
//   - enrichLead returns the consent message with the same
//     machine-readable errorCode so routes can map it to HTTP 403.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mock the Z-AI SDK so no provider call can hit the network ──────
vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn().mockResolvedValue({
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [{ message: { content: 'ok' } }],
            usage: { total_tokens: 10 },
          }),
        },
      },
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

// ── Consent enforcement: controlled per-test via mockHasConsent ────
const mockHasConsent = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('@/lib/compliance/consent-enforcement', () => ({
  hasConsent: mockHasConsent,
  checkConsent: vi.fn(),
  requireConsent: vi.fn(),
  ConsentDeniedError: class ConsentDeniedError extends Error {},
}));

// ── Mock db so the enrichment path never touches a database ────────
const mockLeadFindFirst = vi.hoisted(() => vi.fn());
const mockUserSettingsFindUnique = vi.hoisted(() => vi.fn().mockResolvedValue({
  aiExecutionMode: 'managed', aiByokDefaultProvider: null, aiByokDefaultModel: null,
}));
vi.mock('@/lib/db', () => ({
  db: {
    lead: { findFirst: mockLeadFindFirst },
    userSettings: { findUnique: mockUserSettingsFindUnique },
    usageTracking: { upsert: vi.fn().mockResolvedValue({}) },
    aiUsageEvent: { upsert: vi.fn().mockResolvedValue({}) },
    userAIProvider: { findUnique: vi.fn().mockResolvedValue(null) },
  },
}));

import {
  AI_CONSENT_REQUIRED_CODE,
  isAiConsentErrorMessage,
  grantAiProcessingConsent,
} from '@/lib/ai/consent-gate';
import { executeAICompletion } from '@/lib/ai/ai-provider';
import { enrichLead } from '@/lib/lead-enrichment-service';

// ── Pure helper: message matching ──────────────────────────────────
describe('isAiConsentErrorMessage', () => {
  it('matches the "not granted" variant used by executeAICompletion', () => {
    expect(
      isAiConsentErrorMessage(
        'AI processing consent is not granted. Please grant AI processing consent in Privacy Settings to use AI-powered features.'
      )
    ).toBe(true);
  });

  it('matches the enrichment "not granted" variant', () => {
    expect(
      isAiConsentErrorMessage(
        'AI processing consent is not granted. Please grant AI processing consent in Privacy Settings to use lead enrichment.'
      )
    ).toBe(true);
  });

  it('matches the "check failed" variant', () => {
    expect(
      isAiConsentErrorMessage('AI processing consent check failed: boom')
    ).toBe(true);
  });

  it('does not match unrelated provider errors', () => {
    expect(isAiConsentErrorMessage('Provider timeout')).toBe(false);
    expect(isAiConsentErrorMessage('Insufficient credits')).toBe(false);
    expect(isAiConsentErrorMessage('')).toBe(false);
    expect(isAiConsentErrorMessage(undefined)).toBe(false);
    expect(isAiConsentErrorMessage(null)).toBe(false);
  });
});

// ── Client helper: one-click grant via canonical consent API ──────
describe('grantAiProcessingConsent', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('grants consent through POST /api/gdpr/consent', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await grantAiProcessingConsent();

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/gdpr/consent');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      purpose: 'ai_processing',
      action: 'grant',
      source: 'dashboard',
    });
  });

  it('reports server-side failures', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'nope' }), { status: 500 })
    ) as unknown as typeof fetch;

    const result = await grantAiProcessingConsent();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('nope');
  });

  it('reports network failures without throwing', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;

    const result = await grantAiProcessingConsent();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('offline');
  });
});

// ── Central AI gate: fails closed with machine-readable code ───────
describe('executeAICompletion consent gate', () => {
  beforeEach(() => {
    mockHasConsent.mockReset();
  });

  it('blocks with AI_CONSENT_REQUIRED when consent is not granted', async () => {
    mockHasConsent.mockResolvedValue(false);

    const result = await executeAICompletion(
      { messages: [{ role: 'user', content: 'hi' }] },
      'user-no-consent',
      'test_action'
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe(AI_CONSENT_REQUIRED_CODE);
    expect(result.error).toMatch(/^AI processing consent/);
    // No AI call may be dispatched and no tokens consumed on a block.
    expect(result.tokensUsed).toBe(0);
  });

  it('blocks with AI_CONSENT_REQUIRED when the consent check itself throws', async () => {
    mockHasConsent.mockRejectedValue(new Error('db down'));

    const result = await executeAICompletion(
      { messages: [{ role: 'user', content: 'hi' }] },
      'user-db-down',
      'test_action'
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe(AI_CONSENT_REQUIRED_CODE);
    expect(result.error).toMatch(/^AI processing consent check failed/);
  });

  it('lets the request proceed past the gate when consent is granted', async () => {
    mockHasConsent.mockResolvedValue(true);

    const result = await executeAICompletion(
      { messages: [{ role: 'user', content: 'hi' }] },
      'user-consented',
      'test_action'
    );

    // With consent granted the call must NOT be blocked for consent
    // reasons. It may succeed via the mocked Z-AI provider, or fail for
    // an unrelated provider/configuration reason — either way the
    // consent error code must be absent.
    if (!result.success) {
      expect(result.errorCode).not.toBe(AI_CONSENT_REQUIRED_CODE);
      expect(result.error ?? '').not.toMatch(/^AI processing consent/);
    } else {
      expect(result.content).toBe('ok');
    }
  });
});

// ── Enrichment gate: same machine-readable code ────────────────────
describe('enrichLead consent gate', () => {
  beforeEach(() => {
    mockHasConsent.mockReset();
    mockLeadFindFirst.mockReset();
  });

  it('returns the consent error with errorCode before touching the lead', async () => {
    mockHasConsent.mockResolvedValue(false);
    mockLeadFindFirst.mockResolvedValue(null); // must never be reached

    const result = await enrichLead('lead-1', 'user-no-consent');

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe(AI_CONSENT_REQUIRED_CODE);
    expect(result.error).toMatch(/^AI processing consent/);
    expect(mockLeadFindFirst).not.toHaveBeenCalled();
  });

  it('fails closed with the same code when the consent check throws', async () => {
    mockHasConsent.mockRejectedValue(new Error('db down'));

    const result = await enrichLead('lead-1', 'user-db-down');

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe(AI_CONSENT_REQUIRED_CODE);
  });
});
