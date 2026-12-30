// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — E2E Test: AI Flow (replaces the empty stub)
// NEW-01 §2.3 (issue #222)
//
// REAL consent gate (fail-closed), REAL credit deduction, REAL analysis
// engine — only the Z-AI SDK boundary is mocked (no paid calls). Flow:
// consent-blocked analysis → grant via the real GDPR consent API →
// analysis succeeds → credits charged exactly once → scores clamped.
//
// HERMETIC Z-AI BOUNDARY (CI fix): callZAI()'s pre-flight reads the
// host's .z-ai-config files (cwd → home → /etc). CI runners have none,
// so without mocking the gateway status the provider layer fails fast
// with CONFIGURATION_ERROR and the analysis can never succeed there.
// Mock the gateway status alongside the SDK, per the established
// convention in tests/unit/provider-routing.test.ts. No secrets are
// involved — the mock only reports that a gateway is configured.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { db as flowDb } from '@/lib/db';

vi.mock('@/lib/ai/zai-gateway-config', () => ({
  readZaiGatewayConfigStatus: () => ({
    resolved: true,
    hasBaseUrl: true,
    hasApiKey: true,
    hasToken: true,
    path: null,
    reason: null,
  }),
}));

vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn(async () => ({
      functions: { invoke: vi.fn(async () => []) },
      chat: {
        completions: {
          create: vi.fn(async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    leadScore: 78, opportunityScore: 64, outreachStrategy: 'Direct value pitch',
                    strengths: ['good reviews'], weaknesses: ['no booking'],
                    websiteAnalysis: { quality: 'average', issues: ['slow'], recommendations: ['optimize'] },
                    techAnalysis: { stack: [], maturity: 'basic', gaps: ['no ssl'] },
                    recommendations: ['lead with speed'], purchaseProbability: 55,
                    outreachPriority: 'high', estimatedDealSize: '$2k-5k',
                    bestApproach: 'short email', keyPainPoints: ['lost bookings'],
                  }),
                },
              },
            ],
          })),
        },
      },
    })),
  },
}));

const RUN_ID = `af-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const EMAIL = `${RUN_ID}@test.local`;
const PASSWORD = 'AiFlow-Password-1!';
let userId = '';
let leadId = '';
let cookies: Record<string, string> = {};
let creditsBefore = 0;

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
    name: 'AI Flow', email: EMAIL, password: PASSWORD,
  }));
  const user = await flowDb.user.findUnique({ where: { email: EMAIL } });
  expect(user).not.toBeNull();
  userId = user!.id;
  const verify = (await import('@/app/api/auth/verify-email/route')).POST;
  await verify(buildRequest('http://localhost/api/auth/verify-email', 'POST', {
    email: EMAIL, otp: user!.emailVerificationOtp,
  }));
  const signin = (await import('@/app/api/auth/signin/route')).POST;
  const res = (await signin(buildRequest('http://localhost/api/auth/signin', 'POST', {
    email: EMAIL, password: PASSWORD,
  }))) as NextResponse;
  cookies = extractCookies(res);
  expect(cookies.access_token).toBeTruthy();

  const lead = await flowDb.lead.create({
    data: {
      userId, businessName: `AF_Cafe_${RUN_ID}`, email: `owner-${RUN_ID}@example.com`,
      niche: 'Cafe', country: 'India', stage: 'contacted', source: 'manual',
    },
  });
  leadId = lead.id;
  creditsBefore = (await flowDb.user.findUnique({ where: { id: userId } }))!.credits;
});

afterAll(async () => {
  await flowDb.leadAnalysis.deleteMany({ where: { leadId } }).catch(() => {});
  await flowDb.leadActivity.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.lead.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.creditsLedger.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.userSession.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.userSettings.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.user.deleteMany({ where: { id: userId } }).catch(() => {});
});

describe('E2E: AI Flow (real consent gate → analysis → credits)', () => {
  it('Step 1: AI analysis is consent-blocked by default (fail-closed) before any provider call', async () => {
    const { analyzeLead } = await import('@/lib/ai/lead-analysis-engine');
    const blocked = await analyzeLead({ leadId, userId });
    expect(blocked.success).toBe(false);
    expect(String(blocked.error)).toMatch(/consent/i);
  });

  it('Step 2: granting ai_processing consent through the real GDPR consent API unlocks analysis', async () => {
    const { POST } = await import('@/app/api/gdpr/consent/route');
    const grant = (await POST(
      buildRequest('http://localhost/api/gdpr/consent', 'POST', {
        purpose: 'ai_processing', action: 'grant', source: 'api',
      }, cookies),
    )) as NextResponse;
    expect([200, 201]).toContain(grant.status);

    const { analyzeLead } = await import('@/lib/ai/lead-analysis-engine');
    const result = await analyzeLead({ leadId, userId });
    expect(result.success).toBe(true);

    const analysis = await flowDb.leadAnalysis.findUnique({ where: { leadId } });
    expect(analysis).not.toBeNull();
    for (const score of [
      analysis!.replyScore, analysis!.dealConversionScore,
      analysis!.urgencyScore, analysis!.revenuePotentialScore,
    ]) {
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(100); // clamped
    }
    expect(analysis!.scoreExplanations).toBeTruthy(); // explainable
  });

  it('Step 3: the analysis charged credits exactly once; blocked attempts were refunded', async () => {
    const user = await flowDb.user.findUnique({ where: { id: userId } });
    // Step 1's consent-blocked attempt was REFUNDED (the fixed refund
    // path); only the successful analysis keeps its 5-credit charge.
    expect(user!.credits).toBe(creditsBefore - 5); // deep_analysis = 5 credits

    const { analyzeLead } = await import('@/lib/ai/lead-analysis-engine');
    const cached = await analyzeLead({ leadId, userId });
    expect(cached.success).toBe(true);
    const after = await flowDb.user.findUnique({ where: { id: userId } });
    expect(after!.credits).toBe(creditsBefore - 5); // no double charge on replay
  });

  it('Step 4: consent withdrawal re-blocks AI immediately (no caching of consent)', async () => {
    const { POST } = await import('@/app/api/gdpr/consent/route');
    await POST(
      buildRequest('http://localhost/api/gdpr/consent', 'POST', {
        purpose: 'ai_processing', action: 'withdraw', source: 'api',
      }, cookies),
    );

    // A different lead (no cache) must now be consent-blocked again.
    const lead2 = await flowDb.lead.create({
      data: { userId, businessName: `AF_Cafe2_${RUN_ID}`, niche: 'Cafe', country: 'India', stage: 'contacted', source: 'manual' },
    });
    const { analyzeLead } = await import('@/lib/ai/lead-analysis-engine');
    const blocked = await analyzeLead({ leadId: lead2.id, userId });
    expect(blocked.success).toBe(false);
    expect(String(blocked.error)).toMatch(/consent/i);
    await flowDb.lead.deleteMany({ where: { id: lead2.id } }).catch(() => {});
  });
});
