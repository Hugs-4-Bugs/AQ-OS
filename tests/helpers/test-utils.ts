// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Test Utilities
// ═══════════════════════════════════════════════════════════════════

import { vi } from 'vitest';

// ─── ID + Date helpers (used by mock-data + onboarding-flow E2E tests) ───
// Previously these helpers were missing from test-utils.ts, causing
// `TypeError: randomId is not a function` in tests/e2e/onboarding-flow.test.ts.
// Added here so test files that import { randomId, daysFromNow } work.
export function randomId(): string {
  return `id_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function daysFromNow(days: number): Date {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d;
}

export function daysAgo(days: number): Date {
  return daysFromNow(-days);
}

export function createMockPrisma() {
  return {
    user: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    lead: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    subscription: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), upsert: vi.fn(), count: vi.fn(),
    },
    creditsLedger: {
      create: vi.fn(), findMany: vi.fn(), count: vi.fn(), aggregate: vi.fn(),
    },
    paymentOrder: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    workflowDefinition: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    workflowExecution: {
      findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    auditLog: {
      create: vi.fn(), findMany: vi.fn(), count: vi.fn(),
    },
    notification: {
      create: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn(),
    },
    competitorData: {
      findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    analyticsSnapshot: { findMany: vi.fn(), create: vi.fn(), aggregate: vi.fn() },
    analyticsPrediction: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
    analyticsAnomaly: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
    analyticsInsight: { findMany: vi.fn(), create: vi.fn(), count: vi.fn() },
    gdprRequest: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
    userSettings: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    consentRecord: { create: vi.fn(), findMany: vi.fn() },
    // Onboarding progress (E2E onboarding-flow.test.ts exercises this model;
    // without these mocks, `mockPrisma.onboardingProgress.findFirst` throws
    // TypeError: Cannot read properties of undefined).
    onboardingProgress: {
      findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(),
      create: vi.fn(), update: vi.fn(), upsert: vi.fn(), delete: vi.fn(), count: vi.fn(),
    },
    $transaction: vi.fn((fn) => typeof fn === 'function' ? fn() : fn),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
}

export function createMockRequest(body?: Record<string, unknown>, opts?: {
  method?: string; headers?: Record<string, string>; url?: string;
}) {
  return new Request(opts?.url || 'http://localhost:3000/api/test', {
    method: opts?.method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...opts?.headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

export function createTestUser(overrides?: Record<string, unknown>) {
  return {
    id: 'user_test123', email: 'test@acquisitionos.com', name: 'Test User',
    passwordHash: '$2b$10$hashedpassword123', plan: 'pro', credits: 750,
    creditsMonthly: 750, rolloverCredits: 50, emailVerified: true,
    isActive: true, isTrial: false, role: 'owner', orgId: null,
    ...overrides,
  };
}

export function createTestLead(overrides?: Record<string, unknown>) {
  return {
    id: 'lead_test123', businessName: 'Test Business', ownerName: 'John Doe',
    email: 'john@testbusiness.com', phone: '+1234567890',
    website: 'https://testbusiness.com', niche: 'restaurant',
    city: 'Mumbai', country: 'India', stage: 'discovered',
    conversionScore: 75, replyScore: 60, urgencyScore: 40,
    revenuePotentialScore: 80, isActive: true, userId: 'user_test123',
    ...overrides,
  };
}

export function createTestSubscription(overrides?: Record<string, unknown>) {
  return {
    id: 'sub_test123', userId: 'user_test123', plan: 'pro', status: 'active',
    billingCycle: 'monthly', isTrial: false, cancelAtPeriodEnd: false,
    currentPeriodStart: new Date('2024-01-01'), currentPeriodEnd: new Date('2024-02-01'),
    ...overrides,
  };
}

export function createTestWorkflow(overrides?: Record<string, unknown>) {
  return {
    id: 'wf_test123', userId: 'user_test123', name: 'Test Workflow',
    description: 'A test workflow', status: 'active', triggerType: 'lead_discovered',
    triggerConfig: '{}', nodes: '[]', edges: '[]', version: 1,
    runCount: 0, successCount: 0, failureCount: 0,
    ...overrides,
  };
}

export function createTestPaymentOrder(overrides?: Record<string, unknown>) {
  return {
    id: 'po_test123', userId: 'user_test123', provider: 'razorpay',
    amount: 999, currency: 'INR', plan: 'pro', billingCycle: 'monthly',
    status: 'pending', subtotal: 999, taxRate: 18, taxAmount: 179.82,
    ...overrides,
  };
}

export const MOCK_JWT_PAYLOAD = {
  userId: 'user_test123', email: 'test@acquisitionos.com', plan: 'pro', role: 'owner',
};

export function createAuthHeaders(token = 'mock-jwt-token') {
  return { Authorization: `Bearer ${token}`, Cookie: `accessToken=${token}` };
}
