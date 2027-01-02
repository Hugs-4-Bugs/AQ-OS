// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Stripe Webhook Lifecycle Tests (W3-A / Mandate 6.1)
//
// Covers POST /api/payments/webhook/stripe end-to-end with the Stripe
// SDK fully mocked (NO real network calls):
//   - Signature verification (HMAC-SHA256, t= tolerance, constant-time
//     compare — implemented exactly like the Stripe SDK verifier)
//   - checkout.session.completed (successful activation)
//   - checkout.session.expired (failed checkout)
//   - Amount-manipulation rejection
//   - Duplicate webhook idempotency (event id)
//   - Webhook retry safety (previously errored event reprocessed)
//   - Out-of-order tolerance (stale invoice/subscription events ignored)
//   - Renewal (invoice.payment_succeeded) + failed renewal (past_due)
//   - Cancellation (customer.subscription.deleted)
//   - Downgrade/upgrade (customer.subscription.updated)
//   - Refund (charge.refunded — full + partial)
//   - Dispute outcome (charge.dispute.closed lost/won)
//   - Entitlement reconciliation via the real entitlement-service
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { NextRequest } from 'next/server';

// ── Stripe SDK mock (no real network) ─────────────────────────────
// constructEvent mimics the official Stripe SDK: parses t=/v1= from the
// header, enforces a 300s timestamp tolerance and compares the HMAC
// in constant time.
const WEBHOOK_SECRET = 'whsec_test_lifecycle_secret_123';

const constructEventMock = vi.fn(
  (body: string, sigHeader: string, secret: string): Record<string, unknown> => {
    const parts = sigHeader.split(',').map((p) => p.split('='));
    const t = parts.find((p) => p[0] === 't')?.[1];
    const v1 = parts.find((p) => p[0] === 'v1')?.[1];
    if (!t || !v1) throw new Error('Invalid signature header');

    const age = Math.floor(Date.now() / 1000) - parseInt(t, 10);
    if (Math.abs(age) > 300) throw new Error('Timestamp outside the tolerance zone');

    const expected = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    const a = Buffer.from(expected, 'utf-8');
    const b = Buffer.from(v1, 'utf-8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new Error('Signature mismatch');
    }
    return JSON.parse(body);
  }
);

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(function () {
    return { webhooks: { constructEvent: constructEventMock } };
  }),
}));

// ── Module mocks ──────────────────────────────────────────────────
vi.mock('@/lib/db', () => ({
  db: {
    paymentWebhook: {
      findUnique: vi.fn(),
      upsert: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
    paymentOrder: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    subscription: {
      findFirst: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    user: {
      findUnique: vi.fn(),
      update: vi.fn().mockResolvedValue({}),
    },
    organization: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    creditsLedger: {
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock('@/lib/subscription-service', () => ({
  confirmPaymentAndActivate: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/billing-audit', () => ({
  logPaymentEvent: vi.fn().mockResolvedValue(undefined),
  logSubscriptionEvent: vi.fn().mockResolvedValue(undefined),
  logCreditEvent: vi.fn().mockResolvedValue(undefined),
  logBillingEvent: vi.fn().mockResolvedValue(undefined),
  logEntitlementEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/notification-service', () => ({
  notifyPaymentSuccess: vi.fn().mockResolvedValue(undefined),
  notifyPaymentFailure: vi.fn().mockResolvedValue(undefined),
  notifyRefundProcessed: vi.fn().mockResolvedValue(undefined),
  notifySubscriptionRenewed: vi.fn().mockResolvedValue(undefined),
  notifySubscriptionCancelling: vi.fn().mockResolvedValue(undefined),
  notifySubscriptionExpired: vi.fn().mockResolvedValue(undefined),
  notifyCreditAssigned: vi.fn().mockResolvedValue(undefined),
  notifyChargebackReceived: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/credit-addon-fulfillment', () => ({
  fulfillCreditAddon: vi.fn().mockResolvedValue({ success: true, creditsAdded: 250, newBalance: 300 }),
  isCreditAddonOrder: vi.fn().mockReturnValue(false),
}));

vi.mock('@/lib/coupon-service', () => ({
  incrementCouponUsage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/credit-service', () => ({
  resetMonthlyCredits: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/invoice-pdf-service', () => ({
  generateInvoicePdf: vi.fn().mockResolvedValue({ success: true, pdfUrl: 'https://example.com/invoice.pdf' }),
}));

vi.mock('@/lib/invoice-email-service', () => ({
  sendInvoiceEmail: vi.fn().mockResolvedValue({ sent: true }),
}));

vi.mock('@/lib/logger', () => ({
  default: {
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      debug: vi.fn(),
    }),
  },
}));

vi.mock('@/lib/error-handler', () => ({
  generateRequestId: vi.fn().mockReturnValue('req_test_1'),
}));

vi.mock('@/lib/observability/error-tracker', () => ({
  trackError: vi.fn(),
  getErrorCounts: vi.fn().mockReturnValue({ recentCount: 0, criticalCount: 0 }),
}));

vi.mock('@/lib/security/security-audit', () => ({
  auditSecurityEvent: vi.fn().mockResolvedValue(undefined),
}));

import { db } from '@/lib/db';
import { confirmPaymentAndActivate } from '@/lib/subscription-service';
import { auditSecurityEvent } from '@/lib/security/security-audit';
import { resetMonthlyCredits } from '@/lib/credit-service';
import {
  notifyPaymentSuccess,
  notifyPaymentFailure,
  notifyRefundProcessed,
  notifySubscriptionRenewed,
  notifySubscriptionExpired,
  notifyChargebackReceived,
} from '@/lib/notification-service';
import {
  PLAN_CREDITS,
  checkEntitlement,
  getEntitlements,
  getFeatureLimit,
  type PlanType,
} from '@/lib/entitlement-service';
import { POST as stripeWebhookPOST } from '@/app/api/payments/webhook/stripe/route';

const mockDb = db as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;

// ── Helpers ────────────────────────────────────────────────────────

function signPayload(body: string, secret = WEBHOOK_SECRET, tsSec = Math.floor(Date.now() / 1000)): string {
  const sig = crypto.createHmac('sha256', secret).update(`${tsSec}.${body}`).digest('hex');
  return `t=${tsSec},v1=${sig}`;
}

function webhookRequest(body: string, signature: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/payments/webhook/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
    body,
  });
}

function stripeEvent(type: string, objectId: string, object: Record<string, unknown>, seq = 1): string {
  return JSON.stringify({
    id: `evt_${type.replace(/\./g, '_')}_${objectId}_${seq}`,
    object: 'event',
    api_version: '2024-06-20',
    created: Math.floor(Date.now() / 1000),
    type,
    data: { object },
  });
}

const NOW_SEC = Math.floor(Date.now() / 1000);
const DAY_SEC = 86400;

const baseOrder = {
  id: 'order_1',
  userId: 'user_1',
  provider: 'stripe',
  amount: 19,
  currency: 'USD',
  plan: 'pro',
  billingCycle: 'monthly',
  status: 'pending',
  couponCode: null as string | null,
  providerOrderId: 'cs_test_123',
  providerPaymentId: null as string | null,
};

const activeProSubscription = {
  id: 'sub_db_1',
  userId: 'user_1',
  plan: 'pro',
  status: 'active',
  stripeSubscriptionId: 'sub_stripe_1',
  currentPeriodStart: new Date((NOW_SEC - 15 * DAY_SEC) * 1000),
  currentPeriodEnd: new Date((NOW_SEC + 15 * DAY_SEC) * 1000),
  cancelAtPeriodEnd: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_key';
  mockDb.paymentWebhook.findUnique.mockResolvedValue(null);
  mockDb.paymentWebhook.upsert.mockResolvedValue({});
  mockDb.paymentWebhook.update.mockResolvedValue({});
  mockDb.paymentOrder.findUnique.mockResolvedValue(null);
  mockDb.paymentOrder.findFirst.mockResolvedValue(null);
  mockDb.paymentOrder.update.mockResolvedValue({});
  mockDb.subscription.findFirst.mockResolvedValue(null);
  mockDb.subscription.update.mockResolvedValue({});
  mockDb.user.findUnique.mockResolvedValue({ credits: 300 });
  mockDb.user.update.mockResolvedValue({});
  mockDb.creditsLedger.create.mockResolvedValue({});
  (confirmPaymentAndActivate as ReturnType<typeof vi.fn>).mockResolvedValue({ success: true });
});

// ── Signature verification ─────────────────────────────────────────

describe('Stripe webhook: signature verification', () => {
  it('accepts a correctly signed event and processes it', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      currency: 'usd',
      payment_intent: 'pi_1',
      metadata: { order_id: 'order_1' },
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(confirmPaymentAndActivate).toHaveBeenCalledTimes(1);
  });

  it('rejects a tampered payload (signature mismatch) with 400 + security audit', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      metadata: { order_id: 'order_1' },
    });
    const validSig = signPayload(body);
    const tamperedBody = body.replace('1900', '1'); // payload changed after signing

    const res = await stripeWebhookPOST(webhookRequest(tamperedBody, validSig));

    expect(res.status).toBe(400);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
    expect(auditSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'webhook_signature_invalid' })
    );
  });

  it('rejects a signature with a timestamp older than the 300s tolerance', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
    });
    const staleSig = signPayload(body, WEBHOOK_SECRET, NOW_SEC - 400); // 6m40s old

    const res = await stripeWebhookPOST(webhookRequest(body, staleSig));

    expect(res.status).toBe(400);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
    expect(auditSecurityEvent).toHaveBeenCalled();
  });
});

// ── Successful checkout / activation ───────────────────────────────

describe('Stripe webhook: checkout.session.completed (success path)', () => {
  it('activates the subscription exactly once via confirmPaymentAndActivate', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      currency: 'usd',
      payment_intent: 'pi_1',
      subscription: 'sub_stripe_1',
      customer: 'cus_1',
      metadata: { order_id: 'order_1', user_id: 'user_1', plan: 'pro' },
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(confirmPaymentAndActivate).toHaveBeenCalledTimes(1);
    expect(confirmPaymentAndActivate).toHaveBeenCalledWith('user_1', 'order_1', 'pi_1');
    expect(notifyPaymentSuccess).toHaveBeenCalledTimes(1);
    // Webhook marked processed
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { eventId: expect.stringContaining('checkout_session_completed') },
        data: expect.objectContaining({ processed: true }),
      })
    );
    expect(json.success).toBe(true);
  });

  it('rejects a session whose paid amount does not match the order (amount manipulation)', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 100, // $1 paid — order says $19
      currency: 'usd',
      payment_intent: 'pi_1',
      metadata: { order_id: 'order_1' },
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(400);
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processingError: expect.stringContaining('Amount mismatch'),
        }),
      })
    );
  });

  it('is idempotent for a duplicate event id (already processed)', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      payment_intent: 'pi_1',
      metadata: { order_id: 'order_1' },
    });
    // First delivery already processed this event id
    mockDb.paymentWebhook.findUnique.mockResolvedValue({
      eventId: 'evt_dup',
      processed: true,
      processedAt: new Date(),
    });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.message).toBe('Already processed');
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
    expect(mockDb.paymentOrder.findUnique).not.toHaveBeenCalled();
  });

  it('retries safely: an event that previously errored (processed=false) is reprocessed', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      payment_intent: 'pi_1',
      metadata: { order_id: 'order_1' },
    });
    // Prior attempt crashed after recording receipt but before completion
    mockDb.paymentWebhook.findUnique.mockResolvedValue({
      eventId: 'evt_retry',
      processed: false,
      processingError: 'Transient DB error',
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(confirmPaymentAndActivate).toHaveBeenCalledTimes(1);
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });

  it('skips activation when the order is already completed (cross-event dedup)', async () => {
    const body = stripeEvent('checkout.session.completed', 'cs_test_123', {
      id: 'cs_test_123',
      amount_total: 1900,
      payment_intent: 'pi_1',
      metadata: { order_id: 'order_1' },
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder, status: 'completed' });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.message).toBe('Already processed');
    expect(confirmPaymentAndActivate).not.toHaveBeenCalled();
  });
});

// ── Failed checkout ────────────────────────────────────────────────

describe('Stripe webhook: checkout.session.expired (failure path)', () => {
  it('marks the pending order failed and notifies the user', async () => {
    const body = stripeEvent('checkout.session.expired', 'cs_test_123', {
      id: 'cs_test_123',
      metadata: { order_id: 'order_1' },
    });
    mockDb.paymentOrder.findUnique.mockResolvedValue({ ...baseOrder });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.paymentOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_1' },
        data: expect.objectContaining({ status: 'failed' }),
      })
    );
    expect(notifyPaymentFailure).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user_1', reason: 'Checkout session expired' })
    );
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });
});

// ── Renewal / failed renewal ───────────────────────────────────────

describe('Stripe webhook: invoice lifecycle (renewal)', () => {
  it('invoice.payment_succeeded renews: resets credits, reactivates subscription', async () => {
    const newPeriodStart = NOW_SEC; // subscription advances to a new period
    const body = stripeEvent('invoice.payment_succeeded', 'sub_stripe_1', {
      id: 'in_1',
      subscription: 'sub_stripe_1',
      period_start: newPeriodStart,
      period_end: newPeriodStart + 30 * DAY_SEC,
      total: 1900,
      currency: 'usd',
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(resetMonthlyCredits).toHaveBeenCalledWith('user_1', 'pro');
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sub_db_1' },
        data: expect.objectContaining({ status: 'active' }),
      })
    );
    expect(notifySubscriptionRenewed).toHaveBeenCalledTimes(1);
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });

  it('invoice.payment_failed marks the subscription past_due', async () => {
    const body = stripeEvent('invoice.payment_failed', 'sub_stripe_1', {
      id: 'in_2',
      subscription: 'sub_stripe_1',
      period_start: NOW_SEC - 15 * DAY_SEC, // current period
      period_end: NOW_SEC + 15 * DAY_SEC,
      total: 1900,
      currency: 'usd',
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'past_due' }) })
    );
    expect(notifyPaymentFailure).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'Renewal payment failed' })
    );
  });

  it('OUT-OF-ORDER: a stale invoice.payment_failed for an already-renewed period is ignored', async () => {
    const body = stripeEvent('invoice.payment_failed', 'sub_stripe_1', {
      id: 'in_2',
      subscription: 'sub_stripe_1',
      // Previous period — renewal for the CURRENT period already processed
      period_start: NOW_SEC - 45 * DAY_SEC,
      period_end: NOW_SEC - 15 * DAY_SEC,
      total: 1900,
      currency: 'usd',
    });
    // Stored subscription already advanced to the current period
    mockDb.subscription.findFirst.mockResolvedValue({
      ...activeProSubscription,
      currentPeriodStart: new Date((NOW_SEC - 15 * DAY_SEC) * 1000),
    });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.message).toBe('Stale out-of-order event ignored');
    // The renewed subscription must NOT be regressed to past_due
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(resetMonthlyCredits).not.toHaveBeenCalled();
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });

  it('OUT-OF-ORDER: a stale invoice.paid redelivery does not double-reset credits', async () => {
    const body = stripeEvent('invoice.paid', 'sub_stripe_1', {
      id: 'in_3',
      subscription: 'sub_stripe_1',
      period_start: NOW_SEC - 45 * DAY_SEC,
      period_end: NOW_SEC - 15 * DAY_SEC,
      total: 1900,
      currency: 'usd',
    });
    mockDb.subscription.findFirst.mockResolvedValue({
      ...activeProSubscription,
      currentPeriodStart: new Date((NOW_SEC - 15 * DAY_SEC) * 1000),
    });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(resetMonthlyCredits).not.toHaveBeenCalled();
  });
});

// ── Cancellation / downgrade / upgrade ─────────────────────────────

describe('Stripe webhook: subscription changes', () => {
  it('customer.subscription.deleted cancels: expires subscription, downgrades user to free', async () => {
    const body = stripeEvent('customer.subscription.deleted', 'sub_stripe_1', {
      id: 'sub_stripe_1',
      status: 'canceled',
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sub_db_1' },
        data: expect.objectContaining({ status: 'expired' }),
      })
    );
    expect(mockDb.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user_1' },
        data: expect.objectContaining({
          plan: 'free',
          credits: PLAN_CREDITS.free,
          creditsMonthly: PLAN_CREDITS.free,
        }),
      })
    );
    expect(mockDb.creditsLedger.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'subscription_cancelled' }),
      })
    );
    // Workspace seat cap re-synced to the free-plan limit on cancellation
    expect(mockDb.organization.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerId: 'user_1' } })
    );
    expect(notifySubscriptionExpired).toHaveBeenCalledTimes(1);

    // Entitlement reconciliation: cancelled user loses workflow access
    expect(checkEntitlement('free', 'workflow_access')).toBe(false);
  });

  it('customer.subscription.updated applies a Stripe-side downgrade (pro → starter)', async () => {
    const newPeriodStart = NOW_SEC; // newer than stored period
    const body = stripeEvent('customer.subscription.updated', 'sub_stripe_1', {
      id: 'sub_stripe_1',
      status: 'active',
      metadata: { plan: 'starter' },
      current_period_start: newPeriodStart,
      current_period_end: newPeriodStart + 30 * DAY_SEC,
      cancel_at_period_end: false,
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sub_db_1' },
        data: expect.objectContaining({ plan: 'starter', status: 'active' }),
      })
    );
    expect(mockDb.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user_1' },
        data: expect.objectContaining({ plan: 'starter', creditsMonthly: PLAN_CREDITS.starter }),
      })
    );
  });

  it('OUT-OF-ORDER: a stale customer.subscription.updated event is ignored', async () => {
    const body = stripeEvent('customer.subscription.updated', 'sub_stripe_1', {
      id: 'sub_stripe_1',
      status: 'past_due', // stale status from the previous period
      current_period_start: NOW_SEC - 45 * DAY_SEC,
      current_period_end: NOW_SEC - 15 * DAY_SEC,
      cancel_at_period_end: false,
    });
    mockDb.subscription.findFirst.mockResolvedValue({
      ...activeProSubscription,
      currentPeriodStart: new Date((NOW_SEC - 15 * DAY_SEC) * 1000),
    });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.message).toBe('Stale out-of-order event ignored');
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });

  it('cancellation-at-period-end (cancel_at_period_end=true) notifies without immediate expiry', async () => {
    const body = stripeEvent('customer.subscription.updated', 'sub_stripe_1', {
      id: 'sub_stripe_1',
      status: 'active',
      current_period_start: NOW_SEC - 15 * DAY_SEC,
      current_period_end: NOW_SEC + 15 * DAY_SEC,
      cancel_at_period_end: true,
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    // Subscription stays active until period end — only the flag flips
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'active', cancelAtPeriodEnd: true }),
      })
    );
    expect(mockDb.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ plan: 'free' }) })
    );
  });
});

// ── Refunds ────────────────────────────────────────────────────────

describe('Stripe webhook: charge.refunded', () => {
  const refundedOrder = {
    ...baseOrder,
    status: 'completed',
    providerPaymentId: 'pi_1',
  };

  it('full refund: marks order refunded, expires subscription, downgrades to free', async () => {
    const body = stripeEvent('charge.refunded', 'ch_1', {
      id: 'ch_1',
      payment_intent: 'pi_1',
      amount_refunded: 1900, // full $19
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue(refundedOrder);
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.paymentOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_1' },
        data: expect.objectContaining({ status: 'refunded' }),
      })
    );
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'expired', plan: 'free' }) })
    );
    expect(mockDb.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ plan: 'free', credits: PLAN_CREDITS.free }),
      })
    );
    expect(mockDb.creditsLedger.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'refund_adjustment' }),
      })
    );
    // Seat cap synced to free on refund downgrade
    expect(mockDb.organization.updateMany).toHaveBeenCalled();
    expect(notifyRefundProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ isFullRefund: true, refundAmount: 19 })
    );
  });

  it('partial refund: marks order refunded but keeps the subscription active', async () => {
    const body = stripeEvent('charge.refunded', 'ch_1', {
      id: 'ch_1',
      payment_intent: 'pi_1',
      amount_refunded: 500, // $5 of $19
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue(refundedOrder);
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.paymentOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'refunded' }) })
    );
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(mockDb.user.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ plan: 'free' }) })
    );
    expect(notifyRefundProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ isFullRefund: false })
    );
  });

  it('is idempotent: skips an order that is already refunded', async () => {
    const body = stripeEvent('charge.refunded', 'ch_1', {
      id: 'ch_1',
      payment_intent: 'pi_1',
      amount_refunded: 1900,
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue({ ...refundedOrder, status: 'refunded' });

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.message).toBe('Already processed');
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(mockDb.user.update).not.toHaveBeenCalled();
  });
});

// ── Disputes / chargebacks ─────────────────────────────────────────

describe('Stripe webhook: charge.dispute.closed (chargeback outcome)', () => {
  const disputedOrder = {
    ...baseOrder,
    status: 'completed',
    providerPaymentId: 'pi_1',
  };

  it('lost dispute revokes entitlements: order refunded, subscription expired, user free', async () => {
    const body = stripeEvent('charge.dispute.closed', 'dp_1', {
      id: 'dp_1',
      object: 'dispute',
      payment_intent: 'pi_1',
      charge: 'ch_1',
      status: 'lost',
      reason: 'fraudulent',
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue(disputedOrder);
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.paymentOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order_1' },
        data: expect.objectContaining({ status: 'refunded' }),
      })
    );
    expect(mockDb.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'expired', plan: 'free' }) })
    );
    expect(mockDb.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ plan: 'free', credits: PLAN_CREDITS.free }),
      })
    );
    expect(mockDb.creditsLedger.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'chargeback_adjustment' }),
      })
    );
    // Seat cap synced to free when the chargeback revokes the plan
    expect(mockDb.organization.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerId: 'user_1' } })
    );
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });

  it('won dispute keeps payment and entitlements intact', async () => {
    const body = stripeEvent('charge.dispute.closed', 'dp_2', {
      id: 'dp_2',
      object: 'dispute',
      payment_intent: 'pi_1',
      charge: 'ch_1',
      status: 'won',
      reason: 'product_unreceived',
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue(disputedOrder);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.paymentOrder.update).not.toHaveBeenCalled();
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
    expect(mockDb.user.update).not.toHaveBeenCalled();
    expect(mockDb.paymentWebhook.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processed: true }) })
    );
  });

  it('lost dispute is idempotent when protections were already applied (order already refunded)', async () => {
    const body = stripeEvent('charge.dispute.closed', 'dp_3', {
      id: 'dp_3',
      object: 'dispute',
      payment_intent: 'pi_1',
      charge: 'ch_1',
      status: 'lost',
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue({ ...disputedOrder, status: 'refunded' });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(mockDb.user.update).not.toHaveBeenCalled();
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
  });

  it('charge.dispute.created (under review) notifies but does not revoke entitlements', async () => {
    const body = stripeEvent('charge.dispute.created', 'dp_4', {
      id: 'dp_4',
      object: 'dispute',
      payment_intent: 'pi_1',
      charge: 'ch_1',
      status: 'needs_response',
      reason: 'product_unreceived',
      amount: 1900,
      currency: 'usd',
    });
    mockDb.paymentOrder.findFirst.mockResolvedValue(disputedOrder);

    const res = await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    expect(res.status).toBe(200);
    expect(notifyChargebackReceived).toHaveBeenCalledTimes(1);
    expect(mockDb.user.update).not.toHaveBeenCalled();
    expect(mockDb.subscription.update).not.toHaveBeenCalled();
  });
});

// ── Entitlement reconciliation (single source of truth) ────────────

describe('Entitlement reconciliation: webhook plan state → entitlement-service', () => {
  it('derives correct entitlements for every plan the webhooks can set', () => {
    // Plans written by the webhook lifecycle
    const plansAfterLifecycle: PlanType[] = ['free', 'starter', 'pro'];

    for (const plan of plansAfterLifecycle) {
      const entitlements = getEntitlements(plan);
      expect(entitlements.workflow_access.enabled).toBe(plan === 'pro');
      expect(entitlements.lead_discovery.limit).toBe(
        plan === 'free' ? 10 : plan === 'starter' ? 25 : null
      );
    }

    // Free (post-cancel/refund/chargeback): restricted
    expect(checkEntitlement('free', 'workflow_access')).toBe(false);
    expect(checkEntitlement('free', 'deep_analysis')).toBe(false);
    expect(getFeatureLimit('free', 'lead_discovery')).toBe(10);

    // Pro (post-activation): full access
    expect(checkEntitlement('pro', 'workflow_access')).toBe(true);
    expect(getFeatureLimit('pro', 'business_profiles')).toBe(3);

    // Starter (post-downgrade): middle tier
    expect(checkEntitlement('starter', 'workflow_access')).toBe(false);
    expect(getFeatureLimit('starter', 'lead_discovery')).toBe(25);
  });

  it('webhook credit mutations use PLAN_CREDITS from the entitlement-service (no second source)', async () => {
    // Cancellation path must reset to the same PLAN_CREDITS.free the
    // entitlement-service defines.
    const body = stripeEvent('customer.subscription.deleted', 'sub_stripe_1', {
      id: 'sub_stripe_1',
      status: 'canceled',
    });
    mockDb.subscription.findFirst.mockResolvedValue(activeProSubscription);

    await stripeWebhookPOST(webhookRequest(body, signPayload(body)));

    const userUpdateCall = mockDb.user.update.mock.calls.find(
      (c) => (c[0] as { data?: { plan?: string } }).data?.plan === 'free'
    );
    expect(userUpdateCall).toBeDefined();
    expect((userUpdateCall![0] as { data: { credits: number } }).data.credits).toBe(PLAN_CREDITS.free);
    expect((userUpdateCall![0] as { data: { creditsMonthly: number } }).data.creditsMonthly).toBe(
      PLAN_CREDITS.free
    );
  });
});

afterEach(() => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_SECRET_KEY;
});
