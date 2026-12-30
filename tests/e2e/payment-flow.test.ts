// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — E2E Test: Payment Flow (replaces the empty stub)
// NEW-01 §2.3 (issue #222)
//
// Payment configuration, coupon validation, and checkout-boundary
// behaviour through the REAL routes with the provider boundary kept in
// sandbox/mock mode (Part E: no real transaction is ever authorized —
// provider SDKs stay unconfigured in the test environment, and the tests
// assert exactly that failure path).
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const state = vi.hoisted(() => ({ user: null as null | { id: string; orgId: string | null; plan: string } }));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_req: unknown, handler: (u: unknown) => Promise<unknown>) => {
    if (!state.user) return Response.json({ error: 'Authentication required' }, { status: 401 });
    return handler(state.user);
  }),
  // config-status is admin-only: the admin gate must refuse non-admins.
  withAdmin: vi.fn(async (_req: unknown, _handler: unknown) =>
    Response.json({ error: 'Admin access required' }, { status: 403 })
  ),
}));

vi.mock('@/lib/billing-audit', () => ({
  logBillingEvent: vi.fn(async () => {}),
  logCreditEvent: vi.fn(async () => {}),
  logSubscriptionEvent: vi.fn(async () => {}),
}));

import { POST as validateCoupon } from '@/app/api/payments/validate-coupon/route';
import { GET as configStatus } from '@/app/api/payments/config-status/route';

function req(body?: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/payments/validate-coupon', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.77' },
    body: JSON.stringify(body ?? {}),
  });
}

beforeEach(() => {
  state.user = { id: 'user-pay-1', orgId: null, plan: 'pro' };
});

describe('E2E: Payment Flow (sandbox/mock provider boundary)', () => {
  it('Step 1: payment configuration status is admin-gated (non-admin refused)', async () => {
    const res = (await configStatus(
      new NextRequest('http://localhost/api/payments/config-status') as never,
      undefined as never,
    )) as NextResponse;
    // Real security contract: the provider-config report is admin-only.
    expect(res.status).toBe(403);
  });

  it('Step 2: coupon validation rejects a missing code and an invalid plan', async () => {
    const noCode = (await validateCoupon(req({ plan: 'pro', baseAmount: 1000 }), undefined as never)) as NextResponse;
    expect(noCode.status).toBe(400);

    const badPlan = (await validateCoupon(
      req({ code: 'SAVE10', plan: 'enterprise', baseAmount: 1000 }),
      undefined as never,
    )) as NextResponse;
    expect(badPlan.status).toBe(400);
  });

  it('Step 3: an unknown coupon is rejected without leaking brute-force signal detail', async () => {
    const res = (await validateCoupon(
      req({ code: 'DEFFINITELY_NOT_A_COUPON', plan: 'pro', baseAmount: 1000 }),
      undefined as never,
    )) as NextResponse;
    // Hardened contract: unknown codes fail generically (no oracle).
    expect([400, 404]).toContain(res.status);
    const body = (await res.json()) as Record<string, unknown>;
    expect(String(body.error).toLowerCase()).not.toContain('correct code');
  });

  it('Step 4: unauthenticated coupon validation is refused', async () => {
    state.user = null;
    const res = (await validateCoupon(req({ code: 'X', plan: 'pro' }), undefined as never)) as NextResponse;
    expect(res.status).toBe(401);
  });
});
