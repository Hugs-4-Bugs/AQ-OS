// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Stripe Checkout Lifecycle Tests (W3-A / Mandate 6.1)
//
// Covers checkout session creation (server-side pricing only — the
// client never supplies an amount) and the post-redirect verification
// endpoint, with the Stripe SDK fully mocked (NO real network calls):
//   - createStripeCheckoutSession success/failure (payment-service)
//   - POST /api/payments/create-stripe-session (route-level guards)
//   - GET/POST /api/payments/verify-session (activation only after
//     SERVER-SIDE verification with Stripe — a frontend callback alone
//     never grants entitlements)
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Stripe SDK mock (no real network) ─────────────────────────────
const mockCheckoutSessionsCreate = vi.fn();
const mockCheckoutSessionsRetrieve = vi.fn();

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(function () {
    return {
      checkout: {
        sessions: {
          create: mockCheckoutSessionsCreate,
          retrieve: mockCheckoutSessionsRetrieve,
        },
      },
      webhooks: {
        constructEvent: vi.fn(),
      },
    };
  }),
}));

vi.mock('razorpay', () => ({
  default: vi.fn().mockImplementation(function () {
    return { orders: { create: vi.fn() }, payments: { fetch: vi.fn() }, refunds: { create: vi.fn() } };
  }),
}));

// ── Module mocks ──────────────────────────────────────────────────
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    subscription: {
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    paymentOrder: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    creditsLedger: {
      create: vi.fn().mockResolvedValue({}),
    },
    notification: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock('@/lib/auth-middleware', () => ({
  withAuth: vi.fn(async (_request: NextRequest, handler: (user: unknown) => Promise<unknown>) =>
    handler({ id: 'user_1', email: 'buyer@example.com', name: 'Buyer', plan: 'free' })
  ),
  withSuperAdmin: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getUserAgent: vi.fn().mockReturnValue('vitest-agent'),
}));

vi.mock('@/lib/billing-audit', () => ({
  logPaymentEvent: vi.fn().mockResolvedValue(undefined),
  logSubscriptionEvent: vi.fn().mockResolvedValue(undefined),
  logCreditEvent: vi.fn().mockResolvedValue(undefined),
  logBillingEvent: vi.fn().mockResolvedValue(undefined),
  logEntitlementEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/coupon-service', () => ({
  validateAndApplyCoupon: vi.fn().mockResolvedValue(null),
  incrementCouponUsage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/credit-service', () => ({
  addCredits: vi.fn().mockResolvedValue(true),
  resetMonthlyCredits: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/gst-service', () => ({
  calculateGST: vi.fn().mockReturnValue({ taxAmount: 0, taxRate: 0, inclusive: false }),
  isIndianUser: vi.fn().mockReturnValue(false),
  validateGSTNumber: vi.fn().mockReturnValue({ valid: false }),
}));

vi.mock('@/lib/observability/logger', () => ({
  createModuleLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@/lib/app-url', () => ({
  getAppUrl: vi.fn().mockReturnValue('https://app.example.com'),
}));

vi.mock('@/lib/subscription-service', () => ({
  confirmPaymentAndActivate: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/credit-addon-fulfillment', () => ({
  fulfillCreditAddon: vi.fn().mockResolvedValue({ success: true, creditsAdded: 250, newBalance: 300 }),
  isCreditAddonOrder: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/invoice-pdf-service', () => ({
  generateInvoicePdf: vi.fn().mockResolvedValue({ success: true, pdfUrl: 'https://example.com/invoice.pdf' }),
}));

vi.mock('@/lib/invoice-email-service', () => ({
  sendInvoiceEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

import { db } from '@/lib/db';
import { confirmPaymentAndActivate } from '@/lib/subscription-service';
import { logBillingEvent } from '@/lib/billing-audit';
import { createStripeCheckoutSession } from '@/lib/payment-service';
import { POST as createStripeSessionPOST } from '@/app/api/payments/create-stripe-session/route';
import { GET as verifySessionGET } from '@/app/api/payments/verify-session/route';

const mockDb = db as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

const PRO_MONTHLY_PRICE_ID = 'price_test_pro_monthly_0001';

const baseUser = { plan: 'free', country: 'US' };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key';
  process.env.APP_URL = 'https://app.example.com';
  process.env[`STRIPE_PRICE_PRO_MONTHLY_ID`] = PRO_MONTHLY_PRICE_ID;

  mockDb.user.findUnique.mockResolvedValue(baseUser);
  mockDb.subscription.findFirst.mockResolvedValue(null);
  mockDb.paymentOrder.findFirst.mockResolvedValue(null);
  mockDb.paymentOrder.findUnique.mockResolvedValue(null);
  mockDb.paymentOrder.create.mockResolvedValue({
    id: 'order_new_1',
    userId: 'user_1',
    provider: 'stripe',
    amount: 0,
    currency: 'USD',
    plan: 'pro',
    billingCycle: 'monthly',
    status: 'pending',
  });
  mockDb.paymentOrder.update.mockResolvedValue({});

  mockCheckoutSessionsCreate.mockResolvedValue({
    id: 'cs_test_abc123',
    url: 'https://checkout.stripe.com/pay/cs_test_abc123',
    amount_total: 1900,
    currency: 'usd',
  });
  mockCheckoutSessionsRetrieve.mockResolvedValue(null);
});

afterEach(() => {
  delete process.env[`STRIPE_PRICE_PRO_MONTHLY_ID`];
  delete process.env.STRIPE_SECRET_KEY;
});

// ── Checkout session creation (payment-service) ───────────────────

describe('createStripeCheckoutSession (server-side pricing)', () => {
  it('creates a subscription checkout from the env-configured Stripe Price (never a client amount)', async () => {
    const result = await createStripeCheckoutSession({
      userId: 'user_1',
      plan: 'pro',
      billingCycle: 'monthly',
    });

    expect(result.success).toBe(true);
    expect(result.stripeSessionId).toBe('cs_test_abc123');
    expect(result.stripeSessionUrl).toContain('checkout.stripe.com');
    expect(result.amount).toBe(19); // taken from the session (Price object), not the client
    expect(result.currency).toBe('USD');
    expect(result.creditsAllocated).toBe(750);

    // The session is built from the server-side price ID only
    expect(mockCheckoutSessionsCreate).toHaveBeenCalledTimes(1);
    const params = mockCheckoutSessionsCreate.mock.calls[0][0];
    expect(params.mode).toBe('subscription');
    expect(params.line_items).toEqual([{ price: PRO_MONTHLY_PRICE_ID, quantity: 1 }]);
    // No inline price_data / amount anywhere → client cannot influence the charge
    expect(JSON.stringify(params)).not.toContain('price_data');
    expect(JSON.stringify(params)).not.toContain('unit_amount');
    // Order linkage metadata for the webhook
    expect(params.metadata.order_id).toBe('order_new_1');
    expect(params.client_reference_id).toBe('user_1');
  });

  it('records a pending order first, then syncs it with the real session amount', async () => {
    await createStripeCheckoutSession({ userId: 'user_1', plan: 'pro', billingCycle: 'monthly' });

    const created = mockDb.paymentOrder.create.mock.calls[0][0] as { data: { status: string; amount: number; provider: string } };
    expect(created.data.status).toBe('pending');
    expect(created.data.provider).toBe('stripe');

    const updated = mockDb.paymentOrder.update.mock.calls[0][0] as { where: { id: string }; data: { amount: number; providerOrderId: string } };
    expect(updated.where.id).toBe('order_new_1');
    expect(updated.data.providerOrderId).toBe('cs_test_abc123');
    expect(updated.data.amount).toBe(19);
  });

  it('fails loudly when the plan price ID is not configured (fail-closed, no session created)', async () => {
    delete process.env.STRIPE_PRICE_PRO_MONTHLY_ID;

    const result = await createStripeCheckoutSession({ userId: 'user_1', plan: 'pro', billingCycle: 'monthly' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('STRIPE_PRICE_PRO_MONTHLY_ID');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
    expect(mockDb.paymentOrder.create).not.toHaveBeenCalled();
  });

  it('returns a failure result when the Stripe SDK throws (failed checkout)', async () => {
    mockCheckoutSessionsCreate.mockRejectedValue(new Error('Stripe API connection refused'));

    const result = await createStripeCheckoutSession({ userId: 'user_1', plan: 'pro', billingCycle: 'monthly' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Stripe API connection refused');
  });

  it('rejects a same-plan / same-cycle purchase as a no-op', async () => {
    mockDb.user.findUnique.mockResolvedValue({ plan: 'pro', country: 'US' });
    mockDb.subscription.findFirst.mockResolvedValue({ billingCycle: 'monthly' });

    const result = await createStripeCheckoutSession({ userId: 'user_1', plan: 'pro', billingCycle: 'monthly' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('already on the pro');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('rejects an invalid plan', async () => {
    const result = await createStripeCheckoutSession({
      userId: 'user_1',
      plan: 'free' as never,
      billingCycle: 'monthly',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid plan');
  });
});

// ── POST /api/payments/create-stripe-session (route guards) ───────

describe('POST /api/payments/create-stripe-session', () => {
  function routeRequest(body: unknown): NextRequest {
    return new NextRequest('http://localhost:3000/api/payments/create-stripe-session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns the session URL for a valid request and audits the initiation', async () => {
    const res = await createStripeSessionPOST(
      routeRequest({ plan: 'pro', billingCycle: 'monthly' })
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.sessionId).toBe('cs_test_abc123');
    expect(json.url).toContain('checkout.stripe.com');
    expect(json.orderId).toBe('order_new_1');
    expect(logBillingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', action: 'payment_initiated' })
    );
  });

  it('rejects an invalid plan with 400', async () => {
    const res = await createStripeSessionPOST(routeRequest({ plan: 'enterprise', billingCycle: 'monthly' }));
    expect(res.status).toBe(400);
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('rejects an invalid billing cycle with 400', async () => {
    const res = await createStripeSessionPOST(routeRequest({ plan: 'pro', billingCycle: 'weekly' }));
    expect(res.status).toBe(400);
  });

  it('rejects a same-plan / same-cycle purchase with 400 (no-op, no session created)', async () => {
    mockDb.user.findUnique.mockResolvedValue({ plan: 'pro', country: 'US' });
    mockDb.subscription.findFirst.mockResolvedValue({ billingCycle: 'monthly' });

    const res = await createStripeSessionPOST(routeRequest({ plan: 'pro', billingCycle: 'monthly' }));
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error).toContain('already on the pro');
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });

  it('fails closed with 500 when Stripe is not configured at all', async () => {
    delete process.env.STRIPE_SECRET_KEY;

    const res = await createStripeSessionPOST(routeRequest({ plan: 'pro', billingCycle: 'monthly' }));
    expect(res.status).toBe(500);
    expect(mockCheckoutSessionsCreate).not.toHaveBeenCalled();
  });
});

// ── GET /api/payments/verify-session (activation guards) ──────────

describe('GET /api/payments/verify-session (server-side verification only)', () => {
  const pendingOrder = {
    id: 'order_new_1',
    userId: 'user_1',
    provider: 'stripe',
    providerOrderId: 'cs_test_abc123',
    providerPaymentId: null,
    amount: 19,
    currency: 'USD',
    plan: 'pro',
    billingCycle: 'monthly',
    status: 'pending',
    invoice: null,
  };

  function verifyRequest(sessionId = 'cs_test_abc123'): NextRequest {
    return new NextRequest(
      `http://localhost:3000/api/payments/verify-session?session_id=${sessionId}`
    );
  }

  it('does NOT activate when Stripe reports the session unpaid (frontend callback alone)', async () => {
    mockDb.paymentOrder.findFirst.mockResolvedValue(pendingOrder);
    mockCheckoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_test_abc123',
      payment_status: 'unpaid',
      metadata: { user_id: 'user_1' },
    });

    const res = await verifySessionGET(verifyRequest());
    const json = await res.json();

    expect(json.paid).toBe(false);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
  });

  it('does NOT activate when the session belongs to a different user (ownership check)', async () => {
    mockDb.paymentOrder.findFirst.mockResolvedValue(pendingOrder);
    mockCheckoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_test_abc123',
      payment_status: 'paid',
      amount_total: 1900,
      metadata: { user_id: 'someone_else' },
    });

    const res = await verifySessionGET(verifyRequest());

    expect(res.status).toBe(403);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
  });

  it('does NOT activate when the paid amount does not match the order', async () => {
    mockDb.paymentOrder.findFirst.mockResolvedValue(pendingOrder);
    mockCheckoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_test_abc123',
      payment_status: 'paid',
      amount_total: 100, // $1 paid — order says $19
      metadata: { user_id: 'user_1' },
    });

    const res = await verifySessionGET(verifyRequest());
    expect(res.status).toBe(409);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
  });

  it('activates ONLY after the server-side Stripe retrieval confirms the paid session', async () => {
    mockDb.paymentOrder.findFirst.mockResolvedValue(pendingOrder);
    mockCheckoutSessionsRetrieve.mockResolvedValue({
      id: 'cs_test_abc123',
      payment_status: 'paid',
      amount_total: 1900,
      currency: 'usd',
      payment_intent: 'pi_verified_1',
      metadata: { user_id: 'user_1', plan: 'pro' },
    });
    mockDb.subscription.findFirst.mockResolvedValue({ creditsTotal: 750, status: 'active' });

    const res = await verifySessionGET(verifyRequest());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.paid).toBe(true);
    expect(json.activated).toBe(true);
    expect(confirmPaymentAndActivate).toHaveBeenCalledTimes(1);
    expect(confirmPaymentAndActivate).toHaveBeenCalledWith('user_1', 'order_new_1', 'pi_verified_1');
  });
});
