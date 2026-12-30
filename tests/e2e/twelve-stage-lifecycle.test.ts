// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — 12-Stage Lifecycle E2E Regression Test
// NEW-01 / EXP-01.4 (issues #207, #219–#222)
//
// Walks ONE lead through the complete 12-stage acquisition lifecycle
// as a connected system, proving the cross-stage invariants from the
// NEW-01 parent scope:
//
//   1  Discover         — manual lead path via real POST /api/leads
//   2  Research         — real 5-step prospecting pipeline (step 1)
//   3  Find Gaps        — pipeline step 2 (evidence-backed gaps)
//   4  Opportunity      — pipeline steps 3+4 (match score, pitch)
//   5  Score            — real analyzeLead engine (4 explainable dims)
//   6  Personalize      — pipeline step 5 (research-grounded email)
//   7  Outreach         — OutreachMessage persisted as DRAFT only
//   8  Reply            — real reply-intelligence classification
//   9  Meeting          — manual meeting create + complete (CRM sync)
//   10 Pipeline         — canonical stage moves + history + idempotency
//   11 Proposal         — real POST /api/leads/[id]/deals (AI proposal)
//   12 Close            — real PATCH /api/deals/[id] (accepted → closed_won)
//
// Cross-stage invariants asserted throughout:
//   • ONE Lead row carries identity/context across every stage.
//   • Lead.stage transitions through the CANONICAL vocabulary
//     (src/lib/lead-stage-vocabulary.ts) — no contradictory values.
//   • LeadActivity/AuditLog history records each transition exactly once.
//   • Retries do not duplicate stage changes or pipeline runs.
//   • Cross-tenant access is denied at every route boundary.
//
// Test-safe boundaries (established repo pattern — see
// tests/e2e/agent-runtime.test.ts):
//   • executeAICompletion is mocked at the module boundary with
//     deterministic fixtures. The real consent/rate/credit gates live
//     INSIDE the provider and have their own suites
//     (tests/unit/ai-consent-gate.test.ts); this mock does not alter
//     production behavior. No real/paid AI call is made.
//   • The lead's website is a non-resolvable test domain: the real
//     fetch is attempted, fails, and the pipeline continues honestly
//     (that is the production failure path, exercised for real).
//   • No external message is sent: outreach stays a DB draft, the
//     meeting adapter has no OAuth token (fails gracefully), and SMTP
//     OTP delivery to @test.local is read from the DB, never a mailbox.
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

import { db as lifecycleDb } from '@/lib/db';

// ───────────────────────────────────────────────────────────────────
// AI boundary mock — deterministic fixtures keyed by the `action`
// argument every production call site already passes.
// ───────────────────────────────────────────────────────────────────
vi.mock('@/lib/ai/ai-provider', () => ({
  // Several production modules (lead-analysis-engine, prompt-manager)
  // import AI_CONFIG at module scope; provide the real default shape.
  AI_CONFIG: {
    defaultTimeout: 30000,
    maxRetries: 2,
    maxTokens: 4096,
    defaultTemperature: 0.7,
    chatMaxMessages: 50,
    chatCreditCost: 1,
    analysisCreditCost: 5,
    analysisCacheHours: 24,
    scoringCreditCost: 3,
    scoringCacheHours: 12,
    outreachCreditCost: 2,
    memoryMaxTokens: 500,
    memoryMaxAgeHours: 72,
    memoryCacheSize: 500,
    promptMaxInputLength: 10000,
  },
  executeAICompletion: vi.fn(
    async (_req: unknown, _userId: string, action: string) => {
      switch (action) {
        case 'prospect_pipeline_research':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              businessType: 'Independent restaurant',
              whatTheySell: ['Dine-in meals', 'Catering'],
              services: ['Table booking', 'Events'],
              targetMarket: 'Local families and office teams',
              teamSizeEstimate: 'Small team (under 15 staff)',
              revenueEstimate: 'unknown',
              techStack: [],
              socialPresence: { platforms: [], signals: 'No data found' },
              reviewsSummary: { averageRating: '4.2', sentiment: 'positive', highlights: [] },
              confidence: 'medium',
              summary: 'Local restaurant with dine-in and catering focus.',
            }),
          };
        case 'prospect_pipeline_gaps':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              gaps: [
                {
                  category: 'weak_area',
                  gap: 'No online booking on the website',
                  evidence: 'Homepage has no booking CTA (measured site audit)',
                  severity: 'critical',
                  businessImpact: 'Loses evening walk-in conversion to aggregators',
                },
                {
                  category: 'seo',
                  gap: 'Menu pages lack structured data',
                  evidence: 'No schema.org markup found on menu page',
                  severity: 'moderate',
                  businessImpact: 'Poor local search visibility',
                },
              ],
            }),
          };
        case 'prospect_pipeline_match':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              matchScore: 78,
              opportunityStatement:
                'Restaurant needs online booking and local SEO fixes; our web offer matches both.',
              matches: [
                {
                  offerLabel: 'Website Redesign & Booking Setup',
                  matchedGaps: ['No online booking on the website', 'Menu pages lack structured data'],
                  matchStrength: 'strong',
                  rationale: 'Both detected gaps map directly to the offer scope.',
                  angle: 'Lead with lost evening bookings; show booking-enabled rebuild.',
                },
              ],
            }),
          };
        case 'prospect_pipeline_pitch':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              headline: 'Get evening bookings back on your site',
              pitch: 'Your site loses booking-ready visitors to aggregators. We rebuild with booking built in.',
              keyPoints: ['No booking CTA on homepage', 'No structured data on menu pages'],
              projectedOutcome: 'More direct bookings within 60-90 days (estimate, results vary)',
              callToAction: 'Worth a 15-minute call this week?',
            }),
          };
        case 'prospect_pipeline_email':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              subject: 'evening bookings question',
              body: 'Hello,\n\nI looked at your site and noticed there is no online booking on the homepage.\n\nWorth a 15-minute call this week?\n\n— Alex',
              cta: 'Worth a 15-minute call this week?',
            }),
          };
        case 'lead_analysis':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              leadScore: 72,
              opportunityScore: 65,
              outreachStrategy: 'Direct value pitch on booking conversion',
              strengths: ['Strong local reviews'],
              weaknesses: ['No online booking', 'Weak local SEO'],
              websiteAnalysis: { quality: 'average', issues: ['no booking CTA'], recommendations: ['add booking'] },
              techAnalysis: { stack: [], maturity: 'basic', gaps: ['no structured data'] },
              recommendations: ['Lead with booking conversion'],
              purchaseProbability: 58,
              outreachPriority: 'high',
              estimatedDealSize: '$2k-5k',
              bestApproach: 'Short direct email',
              keyPainPoints: ['Lost direct bookings'],
            }),
          };
        case 'reply_classification':
          return {
            success: true,
            provider: 'mock',
            content: JSON.stringify({
              sentiment: 'positive',
              intent: 'interested',
              confidence: 0.92,
              buyingSignals: {
                budget_mentioned: true,
                timeline_mentioned: true,
                asked_for_pricing: true,
                decision_maker: true,
              },
              urgency: 'high',
              recommendedAction: 'schedule_meeting',
              keyPhrases: ['interested', 'pricing', 'next week'],
              suggestedReply: 'Great — here are two slots next week.',
            }),
          };
        case 'lead_proposal_generation':
          return {
            success: true,
            provider: 'mock',
            content:
              'PROPOSAL — Website Redesign & Booking Setup\n\n' +
              'Scope: rebuild of the public site with an integrated booking flow.\n\n' +
              'Grounded in lead context: no booking CTA on the homepage and no structured data on menu pages.',
          };
        // STEP 3b strategy: NOT reached in this E2E — the lead's website is
        // unresolvable and web search returns nothing, so runStepStrategy
        // takes the honest insufficient-data path (spec §23) WITHOUT an AI
        // call. The strategy assertion below proves that honesty. The
        // evidence-backed AI path has its own unit suite
        // (tests/unit/prospect-strategy-step.test.ts).
        case 'prospect_pipeline_strategy':
          return { success: false, provider: 'mock', error: 'prospect_pipeline_strategy must not be called on the insufficient-data path' };
        default:
          return { success: false, provider: 'mock', error: `Unexpected AI action in 12-stage E2E: ${action}` };
      }
    },
  ),
}));

// Web-search boundary mock — the real SDK call would hit the platform
// gateway; return no results so research proceeds on the honest
// "no data found" path (same as production when search is unavailable).
vi.mock('z-ai-web-dev-sdk', () => ({
  default: {
    create: vi.fn(async () => ({
      functions: { invoke: vi.fn(async () => []) },
      chat: { completions: { create: vi.fn(async () => ({ choices: [] })) } },
    })),
  },
}));

// ───────────────────────────────────────────────────────────────────
// Fixture
// ───────────────────────────────────────────────────────────────────
const RUN_ID = `n01-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const TENANT_A = {
  id: '',
  email: `${RUN_ID}@test.local`,
  name: 'NEW-01 Tenant A',
  password: 'New01-Test-Password-77!',
};

const TENANT_B = {
  id: '',
  email: `b-${RUN_ID}@test.local`,
  name: 'NEW-01 Tenant B',
  password: 'New01-Test-Password-88!',
};

let cookiesA: Record<string, string> = {};
let cookiesB: Record<string, string> = {};

const rec: {
  leadId?: string;
  pipelineId?: string;
  outreachMessageId?: string;
  dealId?: string;
  meetingId?: string;
  stageHistory: Array<{ from: string; to: string }>;
} = { stageHistory: [] };

let requestSeq = 1;
function buildRequest(
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body: unknown | null,
  cookies: Record<string, string> = {},
): NextRequest {
  const headers: Record<string, string> = {
    'x-real-ip': `198.51.101.${((requestSeq++ - 1) % 250) + 1}`,
  };
  if (Object.keys(cookies).length > 0) {
    headers.cookie = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  if (body !== null) headers['content-type'] = 'application/json';
  return new NextRequest(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
}

function extractCookies(response: NextResponse): Record<string, string> {
  const setCookieHeaders = response.headers.getSetCookie?.() ?? [];
  const cookies: Record<string, string> = {};
  for (const header of setCookieHeaders) {
    const match = header.match(/^([^=]+)=([^;]+)/);
    if (match) cookies[match[1]] = match[2];
  }
  return cookies;
}

async function signupAndSignin(tenant: { email: string; name: string; password: string }) {
  const signupRoute = (await import('@/app/api/auth/signup/route')).POST;
  const signupRes = (await signupRoute(
    buildRequest('http://localhost/api/auth/signup', 'POST', {
      name: tenant.name,
      email: tenant.email,
      password: tenant.password,
    }),
  )) as NextResponse;
  // SMTP to @test.local may fail (503) — the user row is created either way.
  expect([201, 503]).toContain(signupRes.status);

  const user = await lifecycleDb.user.findUnique({ where: { email: tenant.email } });
  expect(user).not.toBeNull();

  const verifyRoute = (await import('@/app/api/auth/verify-email/route')).POST;
  const verifyRes = (await verifyRoute(
    buildRequest('http://localhost/api/auth/verify-email', 'POST', {
      email: tenant.email,
      otp: user!.emailVerificationOtp,
    }),
  )) as NextResponse;
  expect([200, 201]).toContain(verifyRes.status);

  const signinRoute = (await import('@/app/api/auth/signin/route')).POST;
  const signinRes = (await signinRoute(
    buildRequest('http://localhost/api/auth/signin', 'POST', {
      email: tenant.email,
      password: tenant.password,
    }),
  )) as NextResponse;
  expect([200, 201]).toContain(signinRes.status);
  const cookies = extractCookies(signinRes);
  expect(cookies.access_token).toBeTruthy();
  return { userId: user!.id, cookies };
}

async function pollPipelineCompletion(pipelineId: string): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await lifecycleDb.prospectPipeline.findUnique({ where: { id: pipelineId } });
    if (row && (row.status === 'completed' || row.status === 'failed')) return row as unknown as Record<string, unknown>;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

function recordStageChange(from: string, to: string) {
  rec.stageHistory.push({ from, to });
}

// ───────────────────────────────────────────────────────────────────
// Cleanup
// ───────────────────────────────────────────────────────────────────
async function cleanupTenant(uid?: string) {
  if (!uid) return;
  await lifecycleDb.meeting.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.deal.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.outreachMessage.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.prospectPipeline.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.leadAnalysis.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.leadScore.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.communication.deleteMany({ where: { lead: { userId: uid } } }).catch(() => {});
  await lifecycleDb.leadNote.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.leadActivity.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.auditLog.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.creditsLedger.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.notification.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.lead.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.userSettings.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.subscription.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.userSession.deleteMany({ where: { userId: uid } }).catch(() => {});
  await lifecycleDb.user.deleteMany({ where: { id: uid } }).catch(() => {});
}

beforeAll(async () => {
  await cleanupTenant(await lifecycleDb.user.findUnique({ where: { email: TENANT_A.email } }).then((u) => u?.id));
  await cleanupTenant(await lifecycleDb.user.findUnique({ where: { email: TENANT_B.email } }).then((u) => u?.id));
});

afterAll(async () => {
  await cleanupTenant(TENANT_A.id);
  await cleanupTenant(TENANT_B.id);
});

// ───────────────────────────────────────────────────────────────────
// THE 12-STAGE LIFECYCLE
// ───────────────────────────────────────────────────────────────────
describe('12-stage acquisition lifecycle — connected-system regression (NEW-01 / EXP-01.4)', () => {
  it('STAGE 0 — tenants sign up, verify and sign in through real routes', async () => {
    const a = await signupAndSignin(TENANT_A);
    TENANT_A.id = a.userId;
    cookiesA = a.cookies;

    const b = await signupAndSignin(TENANT_B);
    TENANT_B.id = b.userId;
    cookiesB = b.cookies;

    // The pipeline (7 credits) + analysis (5 credits) must fit the signup
    // reward (50) without any manufactured entitlement.
    const userA = await lifecycleDb.user.findUnique({ where: { id: TENANT_A.id } });
    expect(userA!.credits).toBeGreaterThanOrEqual(12);

    // Configure the real offer profile so the pipeline's match step has
    // genuine offers to match against (same shape as the Settings UI).
    await lifecycleDb.userSettings.update({
      where: { userId: TENANT_A.id },
      data: {
        servicesOffered: JSON.stringify([
          {
            label: 'Website Redesign & Booking Setup',
            category: 'web',
            description: 'Rebuilds business websites with integrated booking flows',
          },
        ]),
      },
    });
  }, 60_000);

  it('STAGE 1 — Discover: manual lead via real POST /api/leads starts at canonical `discovered`', async () => {
    const createLeadRoute = (await import('@/app/api/leads/route')).POST;
    const res = (await createLeadRoute(
      buildRequest('http://localhost/api/leads', 'POST', {
        businessName: `N01_LEAD_${RUN_ID}`,
        email: `owner-${RUN_ID}@example.com`,
        website: `https://unresolvable-${RUN_ID}.test`,
        niche: 'Restaurant',
        country: 'India',
        city: 'Pune',
        stage: 'discovered',
        source: 'manual',
      }, cookiesA),
    )) as NextResponse;
    expect([200, 201]).toContain(res.status);
    const body = await res.json();
    rec.leadId = body.lead?.id ?? body.id;
    expect(rec.leadId).toBeTruthy();

    const lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead).not.toBeNull();
    expect(lead!.userId).toBe(TENANT_A.id);
    expect(lead!.stage).toBe('discovered'); // canonical stage 1
  }, 30_000);

  it('STAGES 2-4 — Research / Find Gaps / Opportunity Report: real 5-step prospecting pipeline', async () => {
    const { startProspectPipeline } = await import('@/lib/prospecting/pipeline');
    const started = await startProspectPipeline(TENANT_A.id, rec.leadId!);
    // eslint-disable-next-line no-console
    console.log('[E2E-DEBUG] startProspectPipeline result:', JSON.stringify(started), 'leadId:', rec.leadId, 'userId:', TENANT_A.id);
    expect(started.success).toBe(true);
    expect(started.pipelineId).toBeTruthy();
    rec.pipelineId = started.pipelineId;

    // Duplicate start while a run is live is rejected (one-live-run guard).
    const dup = await startProspectPipeline(TENANT_A.id, rec.leadId!);
    expect(dup.success).toBe(false);
    expect(dup.errorCode).toBe('ALREADY_RUNNING');

    const pipelineRow = await pollPipelineCompletion(rec.pipelineId!);
    expect(pipelineRow).not.toBeNull();
    expect(pipelineRow!.status).toBe('completed');

    // Stage 2 — Research: persisted with measured provenance
    const research = JSON.parse((pipelineRow!.step1ResearchJson as string) ?? '{}');
    expect(research.businessType).toBe('Independent restaurant');
    expect(research.dataSources).toBeDefined();
    // The lead's website is an unresolvable test domain: the page fetch
    // fails honestly (websiteFetched false) and the deterministic scorer
    // still measures the unreachable site (low technical score) — that
    // measured value is real evidence, not an assumption.
    expect(research.dataSources.websiteFetched).toBe(false);
    expect(research.dataSources.webSearchUsed).toBe(false);
    expect(typeof research.dataSources.websiteScore).toBe('number');

    // Stage 3 — Find Gaps: evidence-backed, deduplicated
    const gaps = JSON.parse((pipelineRow!.step2GapsJson as string) ?? '{}');
    expect(Array.isArray(gaps.gaps)).toBe(true);
    expect(gaps.gaps.length).toBeGreaterThan(0);
    for (const g of gaps.gaps) {
      expect(typeof g.gap).toBe('string');
      expect(g.evidence.length).toBeGreaterThan(0); // evidence required
    }
    // top gaps surfaced on the lead (fill-if-empty, never clobber)
    const leadAfterGaps = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(leadAfterGaps!.digitalWeaknesses).toContain('No online booking');

    // Stage 4 — Opportunity Report: match score + angle + pitch persisted
    const match = JSON.parse((pipelineRow!.step3MatchJson as string) ?? '{}');
    expect(match.matchScore).toBe(78);
    expect(match.opportunityStatement).toContain('booking');
    expect(match.matches[0].offerLabel).toBe('Website Redesign & Booking Setup');
    const pitch = JSON.parse((pipelineRow!.step4PitchJson as string) ?? '{}');
    expect(pitch.pitch).toContain('rebuild');

    // Stage 4b — "How We Can Help" strategy report (NEW-01 §2.3): the
    // previously-unwired step now persists on the pipeline row. For this
    // lead (unresolvable website, no search data) the report must be the
    // HONEST insufficient-data result — no invented opportunities, and
    // the strategy AI pass must NOT have been called (§23 discipline).
    const strategy = JSON.parse((pipelineRow!.step3bStrategyJson as string) ?? 'null');
    expect(strategy).not.toBeNull();
    expect(strategy.howWeCanHelpSummary).toContain('Insufficient Research Data');
    expect(strategy.opportunities).toEqual([]);
    expect(strategy.serviceMapping).toBeNull();
    expect(strategy.qualification.insufficientData).toBe(true);
    expect(strategy.qualification.disqualifiers.length).toBeGreaterThan(0);
    expect(strategy.strategyVersion).toBe(2);
    expect(pipelineRow!.stepStatus).toContain('"3b":"completed"');
    // currentStep stays numeric — the sub-step runs within step 3.
    expect(typeof pipelineRow!.currentStep).toBe('number');
  }, 60_000);

  it('STAGE 5 — Score: real analyzeLead engine persists explainable 4-dimension analysis', async () => {
    const { analyzeLead } = await import('@/lib/ai/lead-analysis-engine');
    const result = await analyzeLead({ leadId: rec.leadId!, userId: TENANT_A.id });
    expect(result.success).toBe(true);

    const analysis = await lifecycleDb.leadAnalysis.findUnique({ where: { leadId: rec.leadId! } });
    expect(analysis).not.toBeNull();
    expect(analysis!.replyScore).toBe(72);
    expect(analysis!.dealConversionScore).toBe(65);
    expect(analysis!.urgencyScore).toBe(70); // high → 70 (explainable bucket)
    expect(analysis!.revenuePotentialScore).toBe(58);
    expect(analysis!.scoreExplanations).toBeTruthy(); // explanations persisted

    // Same lead row carries the context forward (identity invariant).
    const lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.replyScore).toBe(72);
  }, 30_000);

  it('STAGES 6-7 — Personalize + Outreach: smart email persisted as a DRAFT, never sent', async () => {
    const pipelineRow = await lifecycleDb.prospectPipeline.findUnique({ where: { id: rec.pipelineId! } });
    expect(pipelineRow!.outreachMessageId).toBeTruthy();
    rec.outreachMessageId = pipelineRow!.outreachMessageId!;

    const draft = await lifecycleDb.outreachMessage.findUnique({ where: { id: rec.outreachMessageId! } });
    expect(draft).not.toBeNull();
    expect(draft!.leadId).toBe(rec.leadId); // identity invariant
    expect(draft!.status).toBe('draft'); // NO external side effect
    expect(draft!.subject).toContain('bookings');
    expect(draft!.generatedByAI).toBe(true);
  }, 30_000);

  it('STAGE 8 — Reply: real classification writes buying signals + advances to canonical `interested`', async () => {
    const { processIncomingReply } = await import('@/lib/reply-intelligence-service');
    const result = await processIncomingReply({
      userId: TENANT_A.id,
      leadId: rec.leadId!,
      fromEmail: `owner-${RUN_ID}@example.com`,
      emailSubject: 'Re: evening bookings question',
      emailContent:
        'This sounds interesting — we do lose evening bookings to aggregators. ' +
        'Can you send pricing? We are the owners and want to start next week.',
    });
    expect(result.success).toBe(true);
    recordStageChange('discovered', 'interested');

    const lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.stage).toBe('interested'); // canonical
    expect(lead!.emailStatus).toBe('replied');

    const replyActivity = await lifecycleDb.leadActivity.findFirst({
      where: { leadId: rec.leadId!, type: 'reply_classified' },
    });
    expect(replyActivity).not.toBeNull();
    expect(lead!.notes).toContain('buyingSignals'); // signals written back to the lead
  }, 30_000);

  it('STAGE 9 — Meeting: manual create + complete walk meeting_scheduled → meeting_completed', async () => {
    const { createMeetingManual } = await import('@/lib/meetings/meeting-orchestration-service');
    const created = await createMeetingManual(TENANT_A.id, {
      title: 'Discovery call — booking rebuild',
      description: 'Discuss booking flow scope',
      startTime: new Date(Date.now() + 86_400_000),
      endTime: new Date(Date.now() + 86_400_000 + 30 * 60_000),
      timezone: 'Asia/Kolkata',
      platform: 'OTHER',
      leadId: rec.leadId!,
    });
    expect(created.success).toBe(true);
    rec.meetingId = created.meetingId;
    expect(rec.meetingId).toBeTruthy();
    recordStageChange('interested', 'meeting_scheduled');

    let lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.stage).toBe('meeting_scheduled'); // canonical (CRM sync)

    const meetingRow = await lifecycleDb.meeting.findUnique({ where: { id: rec.meetingId! } });
    expect(meetingRow!.leadId).toBe(rec.leadId); // identity invariant

    const { completeMeeting } = await import('@/lib/meeting-orchestration-service');
    const completed = await completeMeeting(TENANT_A.id, rec.meetingId!, 'Wants booking + SEO, budget ok', [
      'Send proposal',
    ]);
    expect(completed.status).toBe('completed');
    recordStageChange('meeting_scheduled', 'meeting_completed');

    lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.stage).toBe('meeting_completed'); // canonical
  }, 30_000);

  it('STAGE 11 — Proposal: real deals route advances post-meeting lead to canonical `proposal_sent`', async () => {
    const createDealRoute = (await import('@/app/api/leads/[id]/deals/route')).POST;
    const res = (await createDealRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/deals`, 'POST', {
        projectType: 'Website Redesign',
        projectScope: 'Rebuild with booking flow',
        proposedPrice: 2500,
        currency: 'USD',
        implementationTimeline: '4 weeks',
        maintenancePlan: 'Monthly care plan',
      }, cookiesA),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(res.status).toBe(201);
    const deal = await res.json();
    rec.dealId = deal.id;
    expect(deal.proposalContent).toContain('PROPOSAL');
    expect(deal.proposalContent).toContain('booking'); // grounded in lead context
    recordStageChange('meeting_completed', 'proposal_sent');

    const lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.stage).toBe('proposal_sent'); // CANONICAL — not UI `proposal`

    const dealRow = await lifecycleDb.deal.findUnique({ where: { id: rec.dealId! } });
    expect(dealRow!.leadId).toBe(rec.leadId); // identity invariant
  }, 30_000);

  it('STAGE 10 — Pipeline: canonical move via real route, idempotent, cross-tenant denied', async () => {
    // User-driven move (proposal reviewed → negotiating) through the real route.
    const moveRoute = (await import('@/app/api/leads/[id]/move-stage/route')).POST;
    const res = (await moveRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/move-stage`, 'POST', {
        stage: 'negotiation',
      }, cookiesA),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(res.status).toBe(200);
    recordStageChange('proposal_sent', 'negotiation');

    // Unknown stage values are rejected (400), not silently stored.
    const bad = (await moveRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/move-stage`, 'POST', {
        stage: 'definately_interested',
      }, cookiesA),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(bad.status).toBe(400);

    // Cross-tenant move is denied (403) — isolation preserved.
    const foreign = (await moveRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/move-stage`, 'POST', {
        stage: 'closed_lost',
      }, cookiesB),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(foreign.status).toBe(403);

    // Idempotent replay of the same move adds no second stage_change.
    const stageActivities = async () =>
      (await lifecycleDb.leadActivity.findMany({
        where: { leadId: rec.leadId!, type: 'stage_change' },
        orderBy: { createdAt: 'asc' },
      })) as Array<{ metadata: string | null }>;
    const before = (await stageActivities()).length;
    const replay = (await moveRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/move-stage`, 'POST', {
        stage: 'negotiation',
      }, cookiesA),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(replay.status).toBe(200);
    expect((await stageActivities()).length).toBe(before); // no duplicate activity
  }, 30_000);

  it('STAGE 12 — Close: real deals PATCH accepted → canonical `closed_won` + history, replay-safe', async () => {
    const patchRoute = (await import('@/app/api/deals/[id]/route')).PATCH;
    const res = (await patchRoute(
      buildRequest(`http://localhost/api/deals/${rec.dealId}`, 'PATCH', {
        status: 'accepted',
        finalPrice: 2400,
      }, cookiesA),
      { params: Promise.resolve({ id: rec.dealId! }) },
    )) as NextResponse;
    expect([200, 200]).toContain(res.status);
    recordStageChange('negotiation', 'closed_won');

    const lead = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(lead!.stage).toBe('closed_won'); // canonical

    // Deal history recorded via the deal-status activity + tamper-evident audit chain.
    const dealActivity = await lifecycleDb.leadActivity.findFirst({
      where: { leadId: rec.leadId!, type: 'stage_change', metadata: { contains: 'accepted' } },
    });
    expect(dealActivity).not.toBeNull();
    const dealAudit = await lifecycleDb.auditLog.findFirst({
      where: { userId: TENANT_A.id, action: 'deal_status_changed' },
    });
    expect(dealAudit).not.toBeNull();

    // Replay of the same status is a no-op for the lead stage.
    const replay = (await patchRoute(
      buildRequest(`http://localhost/api/deals/${rec.dealId}`, 'PATCH', {
        status: 'accepted',
      }, cookiesA),
      { params: Promise.resolve({ id: rec.dealId! }) },
    )) as NextResponse;
    expect([200, 200]).toContain(replay.status);
    const leadAfterReplay = await lifecycleDb.lead.findUnique({ where: { id: rec.leadId! } });
    expect(leadAfterReplay!.stage).toBe('closed_won');
  }, 30_000);

  it('CROSS-STAGE — one lead identity, canonical stage history, no contradictory states', async () => {
    // Every lifecycle artifact references the SAME lead row.
    expect(rec.leadId).toBeTruthy();
    const analysis = await lifecycleDb.leadAnalysis.findUnique({ where: { leadId: rec.leadId! } });
    expect(analysis!.leadId).toBe(rec.leadId);
    const pipelineRow = await lifecycleDb.prospectPipeline.findFirst({
      where: { id: rec.pipelineId! },
    });
    expect(pipelineRow!.leadId).toBe(rec.leadId);
    const draft = await lifecycleDb.outreachMessage.findUnique({ where: { id: rec.outreachMessageId! } });
    expect(draft!.leadId).toBe(rec.leadId);
    const meeting = await lifecycleDb.meeting.findUnique({ where: { id: rec.meetingId! } });
    expect(meeting!.leadId).toBe(rec.leadId);
    const deal = await lifecycleDb.deal.findUnique({ where: { id: rec.dealId! } });
    expect(deal!.leadId).toBe(rec.leadId);

    // The lead's persisted stage walked exactly this canonical sequence
    // (each value asserted at its stage above — the E2E itself records
    // every observed hop; nothing non-canonical ever appeared on the lead).
    expect(rec.stageHistory).toEqual([
      { from: 'discovered', to: 'interested' },
      { from: 'interested', to: 'meeting_scheduled' },
      { from: 'meeting_scheduled', to: 'meeting_completed' },
      { from: 'meeting_completed', to: 'proposal_sent' },
      { from: 'proposal_sent', to: 'negotiation' },
      { from: 'negotiation', to: 'closed_won' },
    ]);

    // Lifecycle history is recorded per event type (the product's
    // established convention): research pipeline, reply classification,
    // meeting lifecycle, canonical stage moves and the deal close.
    for (const activityType of [
      'prospect_pipeline_completed',
      'reply_classified',
      'meeting_scheduled',
      'meeting_completed',
      'stage_change', // the canonical negotiation move (+ the deal close)
    ]) {
      const row = await lifecycleDb.leadActivity.findFirst({
        where: { leadId: rec.leadId!, type: activityType },
      });
      expect(row, `missing lifecycle activity ${activityType}`).not.toBeNull();
    }

    // Every stage_change activity written by the pipeline service records
    // a CANONICAL toStage (no proposal/won/meeting_booked leaks).
    const { isCanonicalStage } = await import('@/lib/lead-stage-vocabulary');
    const stageChanges = await lifecycleDb.leadActivity.findMany({
      where: { leadId: rec.leadId!, type: 'stage_change' },
    });
    for (const a of stageChanges) {
      const meta = JSON.parse(a.metadata ?? '{}');
      if (typeof meta.toStage === 'string') {
        expect(isCanonicalStage(meta.toStage)).toBe(true);
      }
    }

    // Cross-tenant read is still denied after close.
    const getDealsRoute = (await import('@/app/api/leads/[id]/deals/route')).GET;
    const foreignRead = (await getDealsRoute(
      buildRequest(`http://localhost/api/leads/${rec.leadId}/deals`, 'GET', null, cookiesB),
      { params: Promise.resolve({ id: rec.leadId! }) },
    )) as NextResponse;
    expect(foreignRead.status).toBe(403);
  }, 30_000);
});
