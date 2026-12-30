// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — E2E Test: Lead Flow (replaces the empty stub)
// NEW-01 §2.3 (issue #222)
//
// Real routes + real test database: create → view detail → notes CRUD →
// canonical stage moves (valid/invalid) → activity history. Browser
// automation does not exist in this repo's test infrastructure; this is
// the supported E2E level (see tests/e2e/twelve-stage-lifecycle.test.ts).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { db as flowDb } from '@/lib/db';

const RUN_ID = `lf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const EMAIL = `${RUN_ID}@test.local`;

let cookies: Record<string, string> = {};
let userId = '';
let leadId = '';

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

async function setupUser() {
  const signup = (await import('@/app/api/auth/signup/route')).POST;
  await signup(buildRequest('http://localhost/api/auth/signup', 'POST', {
    name: 'Lead Flow User', email: EMAIL, password: 'LeadFlow-Password-1!',
  }), undefined as never);
  const user = await flowDb.user.findUnique({ where: { email: EMAIL } });
  expect(user).not.toBeNull();
  userId = user!.id;
  await flowDb.user.update({ where: { id: userId }, data: { emailVerified: true } });
  const verify = (await import('@/app/api/auth/verify-email/route')).POST;
  await verify(buildRequest('http://localhost/api/auth/verify-email', 'POST', {
    email: EMAIL, otp: user!.emailVerificationOtp,
  }), undefined as never);
  const signin = (await import('@/app/api/auth/signin/route')).POST;
  const res = (await signin(buildRequest('http://localhost/api/auth/signin', 'POST', {
    email: EMAIL, password: 'LeadFlow-Password-1!',
  }), undefined as never)) as NextResponse;
  cookies = extractCookies(res);
  expect(cookies.access_token).toBeTruthy();
}

beforeAll(async () => {
  const stale = await flowDb.user.findUnique({ where: { email: EMAIL } });
  if (stale) {
    await flowDb.leadActivity.deleteMany({ where: { userId: stale.id } }).catch(() => {});
    await flowDb.leadNote.deleteMany({ where: { userId: stale.id } }).catch(() => {});
    await flowDb.lead.deleteMany({ where: { userId: stale.id } }).catch(() => {});
    await flowDb.userSession.deleteMany({ where: { userId: stale.id } }).catch(() => {});
    await flowDb.userSettings.deleteMany({ where: { userId: stale.id } }).catch(() => {});
    await flowDb.user.deleteMany({ where: { id: stale.id } }).catch(() => {});
  }
  await setupUser();
});

afterAll(async () => {
  if (!userId) return;
  await flowDb.leadActivity.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.leadNote.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.lead.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.userSession.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.userSettings.deleteMany({ where: { userId } }).catch(() => {});
  await flowDb.user.deleteMany({ where: { id: userId } }).catch(() => {});
});

describe('E2E: Lead Flow (real routes, real database)', () => {
  it('Step 1: creates a lead through the real route at the canonical discovered stage', async () => {
    const { POST } = await import('@/app/api/leads/route');
    const res = (await POST(
      buildRequest('http://localhost/api/leads', 'POST', {
        businessName: `LF_Restaurant_${RUN_ID}`,
        email: `owner-${RUN_ID}@example.com`,
        niche: 'Restaurant',
        country: 'India',
        city: 'Pune',
        stage: 'discovered',
        source: 'manual',
      }, cookies),
      undefined as never,
    )) as NextResponse;
    expect([200, 201]).toContain(res.status);
    const body = await res.json();
    leadId = body.lead?.id ?? body.id;
    expect(leadId).toBeTruthy();

    const lead = await flowDb.lead.findUnique({ where: { id: leadId } });
    expect(lead!.stage).toBe('discovered'); // canonical
    expect(lead!.userId).toBe(userId);
  });

  it('Step 2: retrieves the lead detail through the real route', async () => {
    const { GET } = await import('@/app/api/leads/[id]/route');
    const res = (await GET(
      buildRequest(`http://localhost/api/leads/${leadId}`, 'GET', null, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(res.status).toBe(200);
    const body = await res.json();
    const lead = body.lead ?? body;
    expect(lead.businessName ?? lead.business_name).toContain('LF_Restaurant');
  });

  it('Step 3: adds notes through the real route, and requires content', async () => {
    const { POST } = await import('@/app/api/leads/[id]/notes/route');
    const empty = (await POST(
      buildRequest(`http://localhost/api/leads/${leadId}/notes`, 'POST', { content: '' }, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(empty.status).toBe(400);

    const ok = (await POST(
      buildRequest(`http://localhost/api/leads/${leadId}/notes`, 'POST', { content: 'Called, wants menu details' }, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect([200, 201]).toContain(ok.status);

    const ok2 = (await POST(
      buildRequest(`http://localhost/api/leads/${leadId}/notes`, 'POST', { content: 'Send proposal next week' }, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect([200, 201]).toContain(ok2.status);

    // Notes persisted against the same lead identity, newest first.
    const notes = await flowDb.leadNote.findMany({
      where: { leadId },
      orderBy: { createdAt: 'desc' },
    });
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect(notes[0].content).toBe('Send proposal next week');
  });

  it('Step 4: moves the lead through canonical stages and records history; invalid moves rejected', async () => {
    const { POST } = await import('@/app/api/leads/[id]/move-stage/route');
    const valid = (await POST(
      buildRequest(`http://localhost/api/leads/${leadId}/move-stage`, 'POST', { stage: 'analyzed' }, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(valid.status).toBe(200);

    const invalid = (await POST(
      buildRequest(`http://localhost/api/leads/${leadId}/move-stage`, 'POST', { stage: 'definitely_a_typo' }, cookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(invalid.status).toBe(400); // unknown values never persist

    const lead = await flowDb.lead.findUnique({ where: { id: leadId } });
    expect(lead!.stage).toBe('analyzed');

    // The stage change is recorded exactly once with from/to stages.
    const changes = await flowDb.leadActivity.findMany({
      where: { leadId, type: 'stage_change' },
    });
    expect(changes.length).toBe(1);
    const meta = JSON.parse(changes[0].metadata ?? '{}');
    expect(meta.toStage ?? meta.to).toBe('analyzed');
  });

  it('Step 5: cross-tenant access to the lead is denied at the route boundary', async () => {
    // A second tenant cannot view or mutate the lead.
    const foreignEmail = `fx-${RUN_ID}@test.local`;
    const signup = (await import('@/app/api/auth/signup/route')).POST;
    await signup(buildRequest('http://localhost/api/auth/signup', 'POST', {
      name: 'Foreign', email: foreignEmail, password: 'Foreign-Password-1!',
    }), undefined as never);
    const foreignUser = await flowDb.user.findUnique({ where: { email: foreignEmail } });
    await flowDb.user.update({ where: { id: foreignUser!.id }, data: { emailVerified: true } });
    const signin = (await import('@/app/api/auth/signin/route')).POST;
    const signinRes = (await signin(buildRequest('http://localhost/api/auth/signin', 'POST', {
      email: foreignEmail, password: 'Foreign-Password-1!',
    }), undefined as never)) as NextResponse;
    const foreignCookies = extractCookies(signinRes);

    const { GET } = await import('@/app/api/leads/[id]/route');
    const read = (await GET(
      buildRequest(`http://localhost/api/leads/${leadId}`, 'GET', null, foreignCookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(read.status).toBe(403);

    const { POST: move } = await import('@/app/api/leads/[id]/move-stage/route');
    const write = (await move(
      buildRequest(`http://localhost/api/leads/${leadId}/move-stage`, 'POST', { stage: 'closed_lost' }, foreignCookies),
      { params: Promise.resolve({ id: leadId }) },
    )) as NextResponse;
    expect(write.status).toBe(403);

    await flowDb.userSession.deleteMany({ where: { userId: foreignUser!.id } }).catch(() => {});
    await flowDb.userSettings.deleteMany({ where: { userId: foreignUser!.id } }).catch(() => {});
    await flowDb.user.deleteMany({ where: { id: foreignUser!.id } }).catch(() => {});
  });
});
