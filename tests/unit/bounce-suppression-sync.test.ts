// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: bounce → unified suppression sync
// (NEW-02 #224 closure gap-fill)
//
// handleBounceEvent historically auto-suppressed only into the legacy
// EmailUnsubscribe table; the unified EmailSuppression table (consulted
// by the pre-send eligibility gate and the campaign-health suppression
// counts) was never written — its counts were structurally 0. The
// bounce handler now records BOTH. These tests pin the sync contract:
//   - hard_bounce → legacy row + suppressEmail('hard_bounce')
//   - complaint   → legacy row + suppressEmail('complaint')
//   - soft_bounce / auto_reply → no suppression writes at all
//   - already-suppressed (legacy row exists) → no duplicate writes
//   - a unified-table failure never breaks the bounce pipeline
// ═══════════════════════════════════════════════════════════════════
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  existingUnsubscribe: null as Record<string, unknown> | null,
  createdUnsubscribes: [] as Array<Record<string, unknown>>,
  suppressCalls: [] as Array<Record<string, unknown>>,
  suppressImpl: null as null | ((params: Record<string, unknown>) => Promise<void>),
}));

vi.mock('@/lib/db', () => ({
  db: {
    emailBounce: { create: vi.fn(async () => ({})) },
    emailUnsubscribe: {
      findFirst: vi.fn(async () => state.existingUnsubscribe),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        state.createdUnsubscribes.push(args.data);
        return args.data;
      }),
    },
    lead: { update: vi.fn() },
    outreachMessage: { updateMany: vi.fn() },
    bouncePattern: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
  },
}));

vi.mock('@/lib/email/pre-send-eligibility', () => ({
  suppressEmail: vi.fn(async (params: Record<string, unknown>) => {
    state.suppressCalls.push(params);
    if (state.suppressImpl) await state.suppressImpl(params);
  }),
}));

import { handleBounceEvent } from '@/lib/bounce-intelligence';

beforeEach(() => {
  state.existingUnsubscribe = null;
  state.createdUnsubscribes = [];
  state.suppressCalls = [];
  state.suppressImpl = null;
});

describe('handleBounceEvent → unified suppression synchronization', () => {
  it('hard bounce writes the legacy row AND the unified suppression entry with reason hard_bounce', async () => {
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'dead@example.com',
      bounceReason: '550 5.1.1 user unknown',
    });
    expect(result.success).toBe(true);
    expect(result.classification).toBe('hard_bounce');
    expect(result.isSuppressed).toBe(true);
    expect(state.createdUnsubscribes).toHaveLength(1);
    expect(state.createdUnsubscribes[0]).toMatchObject({
      userId: 'user-1',
      email: 'dead@example.com',
    });
    expect(state.suppressCalls).toHaveLength(1);
    expect(state.suppressCalls[0]).toMatchObject({
      email: 'dead@example.com',
      userId: 'user-1',
      reason: 'hard_bounce',
      source: 'system',
    });
  });

  it('complaint writes the unified suppression entry with reason complaint', async () => {
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'angry@example.com',
      bounceReason: 'feedback report: marked as spam (arf)',
    });
    expect(result.success).toBe(true);
    expect(result.classification).toBe('complaint');
    expect(state.suppressCalls).toHaveLength(1);
    expect(state.suppressCalls[0]).toMatchObject({
      email: 'angry@example.com',
      reason: 'complaint',
      source: 'system',
    });
    expect(state.createdUnsubscribes).toHaveLength(1);
  });

  it('soft bounce NEVER writes any suppression row (retryable by design)', async () => {
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'full@example.com',
      bounceReason: 'mailbox full — over quota',
    });
    expect(result.success).toBe(true);
    expect(result.classification).toBe('soft_bounce');
    expect(result.isSuppressed).toBe(false);
    expect(state.suppressCalls).toHaveLength(0);
    expect(state.createdUnsubscribes).toHaveLength(0);
  });

  it('auto-reply NEVER writes any suppression row', async () => {
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'ooo@example.com',
      bounceReason: 'out of office auto reply',
    });
    expect(result.success).toBe(true);
    expect(result.classification).toBe('auto_reply');
    expect(state.suppressCalls).toHaveLength(0);
    expect(state.createdUnsubscribes).toHaveLength(0);
  });

  it('already-suppressed address writes nothing new (idempotent)', async () => {
    state.existingUnsubscribe = { email: 'dead@example.com' };
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'dead@example.com',
      bounceReason: '550 5.1.1 user unknown',
    });
    expect(result.success).toBe(true);
    expect(result.isSuppressed).toBe(true);
    expect(state.createdUnsubscribes).toHaveLength(0);
    expect(state.suppressCalls).toHaveLength(0);
  });

  it('a unified-table failure never breaks the bounce pipeline (legacy row still recorded)', async () => {
    state.suppressImpl = async () => {
      throw new Error('simulated EmailSuppression outage');
    };
    const result = await handleBounceEvent({
      userId: 'user-1',
      email: 'dead@example.com',
      bounceReason: '550 5.1.1 user unknown',
    });
    expect(result.success).toBe(true);
    expect(result.classification).toBe('hard_bounce');
    expect(state.createdUnsubscribes).toHaveLength(1);
  });
});
