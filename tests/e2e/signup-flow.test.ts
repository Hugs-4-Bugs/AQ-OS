// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — E2E Test: Signup Flow (replaces the empty stub)
// NEW-01 §2.3 (issue #222)
//
// The previous file asserted `expect(true).toBe(true)` 15 times. It now
// walks the REAL signup → verification → login → session flow through
// the real routes and the real test database (the same harness level as
// tests/e2e/twelve-stage-lifecycle.test.ts; no browser automation exists
// in this repo's test infrastructure — service/route level is the
// supported E2E form).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { db as flowDb } from '@/lib/db';

const RUN_ID = `suf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const USER_A = {
  id: '',
  email: `${RUN_ID}@test.local`,
  name: 'Signup Flow A',
  password: 'Valid-Flow-Password-9!',
};

let cookiesA: Record<string, string> = {};

function buildRequest(
  url: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  body: unknown | null,
  cookies: Record<string, string> = {},
): NextRequest {
  const headers: Record<string, string> = {};
  if (Object.keys(cookies).length > 0) {
    headers.cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  if (body !== null) headers['content-type'] = 'application/json';
  return new NextRequest(url, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
}

function extractCookies(response: NextResponse): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const header of response.headers.getSetCookie?.() ?? []) {
    const match = header.match(/^([^=]+)=([^;]+)/);
    if (match) cookies[match[1]] = match[2];
  }
  return cookies;
}

async function cleanup(emails: string[]) {
  for (const email of emails) {
    const user = await flowDb.user.findUnique({ where: { email } });
    if (!user) continue;
    await flowDb.userSession.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await flowDb.userSettings.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await flowDb.subscription.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await flowDb.lead.deleteMany({ where: { userId: user.id } }).catch(() => {});
    await flowDb.user.deleteMany({ where: { id: user.id } }).catch(() => {});
  }
}

beforeAll(async () => {
  await cleanup([USER_A.email, `lock-${RUN_ID}@test.local`]);
});

afterAll(async () => {
  await cleanup([USER_A.email, `lock-${RUN_ID}@test.local`]);
});

describe('E2E: Signup Flow (real routes, real database)', () => {
  it('Step 1: signup validates required fields before creating anything', async () => {
    const { POST } = await import('@/app/api/auth/signup/route');
    const missing = (await POST(
      buildRequest('http://localhost/api/auth/signup', 'POST', { name: 'X', password: 'Whatever-123!' }),
      undefined as never,
    )) as NextResponse;
    expect([400, 500]).toContain(missing.status); // validation error, never a created account
    const weak = (await POST(
      buildRequest('http://localhost/api/auth/signup', 'POST', {
        name: 'X',
        email: `missing-${RUN_ID}@test.local`,
        password: 'short',
      }),
      undefined as never,
    )) as NextResponse;
    expect(weak.status).toBe(400);
    const noUser = await flowDb.user.findUnique({ where: { email: `missing-${RUN_ID}@test.local` } });
    expect(noUser).toBeNull();
  });

  it('Step 2: signup creates the account; duplicate email is rejected', async () => {
    const { POST } = await import('@/app/api/auth/signup/route');
    const first = (await POST(
      buildRequest('http://localhost/api/auth/signup', 'POST', USER_A),
      undefined as never,
    )) as NextResponse;
    expect([201, 503]).toContain(first.status); // 503 = SMTP to @test.local may fail; account exists either way

    const created = await flowDb.user.findUnique({ where: { email: USER_A.email } });
    expect(created).not.toBeNull();
    expect(created!.emailVerified).toBe(false); // not verified yet
    USER_A.id = created!.id;

    const duplicate = (await POST(
      buildRequest('http://localhost/api/auth/signup', 'POST', { ...USER_A, name: 'Duplicate' }),
      undefined as never,
    )) as NextResponse;
    // No second account is created: the route answers 409 (duplicate) or
    // 429 (signup rate limiter) — both refuse the duplicate registration.
    expect([409, 429]).toContain(duplicate.status);
    const count = await flowDb.user.count({ where: { email: USER_A.email } });
    expect(count).toBe(1);
  });

  it('Step 3: email verification rejects a wrong OTP and accepts the real one', async () => {
    const { POST } = await import('@/app/api/auth/verify-email/route');
    const user = await flowDb.user.findUnique({ where: { email: USER_A.email } });
    expect(user?.emailVerificationOtp).toBeTruthy();

    const wrong = (await POST(
      buildRequest('http://localhost/api/auth/verify-email', 'POST', { email: USER_A.email, otp: '000000' }),
      undefined as never,
    )) as NextResponse;
    expect(wrong.status).toBe(400);

    const good = (await POST(
      buildRequest('http://localhost/api/auth/verify-email', 'POST', {
        email: USER_A.email,
        otp: user!.emailVerificationOtp,
      }),
      undefined as never,
    )) as NextResponse;
    expect([200, 201]).toContain(good.status);

    const verified = await flowDb.user.findUnique({ where: { email: USER_A.email } });
    expect(verified!.emailVerified).toBe(true);
  });

  it('Step 4: signin rejects wrong credentials and accepts verified ones with cookies', async () => {
    const { POST } = await import('@/app/api/auth/signin/route');
    const wrong = (await POST(
      buildRequest('http://localhost/api/auth/signin', 'POST', { email: USER_A.email, password: 'Wrong-Password-1!' }),
      undefined as never,
    )) as NextResponse;
    expect(wrong.status).toBe(401);

    const right = (await POST(
      buildRequest('http://localhost/api/auth/signin', 'POST', { email: USER_A.email, password: USER_A.password }),
      undefined as never,
    )) as NextResponse;
    expect([200, 201]).toContain(right.status);
    cookiesA = extractCookies(right);
    expect(cookiesA.access_token).toBeTruthy();
  });

  it('Step 5: repeated failed signins lock the account (brute-force protection)', async () => {
    const { POST } = await import('@/app/api/auth/signin/route');
    const lockEmail = `lock-${RUN_ID}@test.local`;
    const { POST: signup } = await import('@/app/api/auth/signup/route');
    await signup(
      buildRequest('http://localhost/api/auth/signup', 'POST', {
        name: 'Lock Me',
        email: lockEmail,
        password: 'Lockable-Password-1!',
      }),
      undefined as never,
    );
    const lockUser = await flowDb.user.findUnique({ where: { email: lockEmail } });
    expect(lockUser).not.toBeNull();
    // Verify out-of-band so only the SIGNIN failures matter.
    const { POST: verify } = await import('@/app/api/auth/verify-email/route');
    await verify(
      buildRequest('http://localhost/api/auth/verify-email', 'POST', {
        email: lockEmail,
        otp: lockUser!.emailVerificationOtp,
      }),
      undefined as never,
    );

    for (let i = 0; i < 8; i++) {
      await POST(
        buildRequest('http://localhost/api/auth/signin', 'POST', { email: lockEmail, password: 'Wrong-Pw-1!' }),
        undefined as never,
      );
    }
    // After repeated failures the CORRECT password must also be refused
    // while the account is locked (the route enforces maxFailedAttempts).
    const locked = (await POST(
      buildRequest('http://localhost/api/auth/signin', 'POST', { email: lockEmail, password: 'Lockable-Password-1!' }),
      undefined as never,
    )) as NextResponse;
    expect([401, 403, 423]).toContain(locked.status);
  });

  it('Step 6: authenticated session reaches /api/auth/me; unauthenticated is refused', async () => {
    const { GET } = await import('@/app/api/auth/me/route');
    const authed = (await GET(
      buildRequest('http://localhost/api/auth/me', 'GET', null, cookiesA),
      undefined as never,
    )) as NextResponse;
    expect(authed.status).toBe(200);
    const me = await authed.json();
    expect(me.user?.email ?? me.email).toBe(USER_A.email);

    const anon = (await GET(
      buildRequest('http://localhost/api/auth/me', 'GET', null),
      undefined as never,
    )) as NextResponse;
    expect(anon.status).toBe(401);
  });
});
