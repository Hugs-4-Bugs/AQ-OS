// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Credit Service (src/lib/credit-service.ts)
// Tests core credit operations: deduct, add, refund, balance, sufficiency
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the billing audit module
vi.mock('@/lib/billing-audit', () => ({
  logCreditEvent: vi.fn().mockResolvedValue(undefined),
}));

// Mock the entitlement-service module
vi.mock('@/lib/entitlement-service', () => ({
  PLAN_CREDITS: { free: 50, starter: 150, pro: 750, elite: 2000 },
}));

// Use vi.hoisted to create mockPrisma before vi.mock hoisting
const mockPrisma = vi.hoisted(() => {
  const mp = {
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    creditsLedger: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    creditAddon: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    },
    $transaction: vi.fn((fn: unknown) => {
      if (typeof fn === 'function') {
        return fn(mp);
      }
      return Promise.resolve(fn);
    }),
  };
  return mp;
});

vi.mock('@/lib/db', () => ({
  db: mockPrisma,
}));

// Import after mocking
import { deductCredits, addCredits, getCreditBalance, checkCreditSufficiency, refundCredits, addCreditAddon, getActionCost, getAllCreditCosts } from '@/lib/credit-service';

describe('credit-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── deductCredits ──────────────────────────────────────────────

  describe('deductCredits', () => {
    it('should deduct credits successfully when balance is sufficient', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50, plan: 'free' });
      mockPrisma.user.update.mockResolvedValue({ credits: 49 });
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: { userId: string; action: string; credits: number; balance: number } }) => {
        const entry = { id: 'ledger-1', ...args.data };
        return entry;
      });

      const result = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
      });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(49);
      expect(result.ledgerEntryId).toBe('ledger-1');
    });

    it('should fail when credits are insufficient (atomic decrement rolls back, never negative)', async () => {
      // Atomic implementation: the deduction is a single conditional
      // UPDATE (credits = credits - cost); an insufficient balance leaves
      // the post-decrement row negative, which throws inside the transaction
      // and rolls the decrement back. The mock models that: 0.5 - 1 = -0.5.
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 0.5, plan: 'free' });
      mockPrisma.user.update.mockResolvedValue({ credits: -0.5, plan: 'free' });

      const result = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Insufficient credits');
      // No ledger row may be written when the deduction is rejected.
      expect(mockPrisma.creditsLedger.create).not.toHaveBeenCalled();
    });

    it('should fail when cost is 0 or negative', async () => {
      const result = await deductCredits({
        userId: 'user-1',
        action: 'free_action',
        cost: 0,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('greater than 0');
    });

    it('should return alreadyProcessed when idempotency key matches', async () => {
      mockPrisma.creditsLedger.findFirst.mockResolvedValue({
        id: 'existing-ledger-1',
        balance: 45,
        action: 'lead_discovery_idempotent_key123',
      });

      const result = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
        idempotencyKey: 'key123',
      });

      expect(result.success).toBe(true);
      expect(result.alreadyProcessed).toBe(true);
      expect(result.newBalance).toBe(45);
    });

    it('should fail when user is not found', async () => {
      // Atomic decrement: a missing user makes tx.user.update throw (P2025)
      // inside the transaction, which rolls back and surfaces as a failure.
      mockPrisma.user.findUnique.mockResolvedValue(null);
      mockPrisma.user.update.mockRejectedValue(new Error('Record not found'));

      const result = await deductCredits({
        userId: 'nonexistent',
        action: 'lead_discovery',
        cost: 1,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('persists the idempotencyKey column so the DB UNIQUE backstop can reject concurrent duplicates', async () => {
      mockPrisma.user.update.mockResolvedValue({ credits: 49, plan: 'free' });
      mockPrisma.creditsLedger.findFirst.mockResolvedValue(null);
      let written: Record<string, unknown> | null = null;
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: Record<string, unknown> }) => {
        written = { id: 'ledger-col-1', ...args.data };
        return written;
      });

      const result = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
        idempotencyKey: 'key-col-1',
      });

      expect(result.success).toBe(true);
      // The row must carry the raw key for UNIQUE(userId, idempotencyKey)…
      expect(written!.idempotencyKey).toBe('key-col-1');
      // …AND the legacy composite action label (backwards-compatible replay lookups).
      expect(written!.action).toBe('lead_discovery_idempotent_key-col-1');
    });

    it('reports alreadyProcessed when a concurrent duplicate loses the DB UNIQUE race (P2002)', async () => {
      mockPrisma.user.update.mockResolvedValue({ credits: 49, plan: 'free' });
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(null);
      // The transaction lost the race: the ledger insert hit UNIQUE(userId, idempotencyKey)
      mockPrisma.creditsLedger.create.mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed on the fields: (`userId`, `idempotencyKey`)'), { code: 'P2002' })
      );
      // …and the re-read finds the winner's committed row.
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce({
        id: 'ledger-winner',
        balance: 49,
        action: 'lead_discovery_idempotent_key-race',
        idempotencyKey: 'key-race',
      });

      const result = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
        idempotencyKey: 'key-race',
      });

      // The loser must be reported as an idempotent replay of the winner —
      // never as a failure (which would trigger caller retries) and never
      // as a second charge.
      expect(result.success).toBe(true);
      expect(result.alreadyProcessed).toBe(true);
      expect(result.ledgerEntryId).toBe('ledger-winner');
      expect(result.newBalance).toBe(49);
    });
  });

  // ── addCredits ─────────────────────────────────────────────────

  describe('addCredits', () => {
    it('should add credits successfully', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50 });
      mockPrisma.user.update.mockResolvedValue({ credits: 100 });
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: { userId: string; action: string; credits: number; balance: number } }) => {
        return { id: 'ledger-add-1', ...args.data };
      });
      mockPrisma.creditsLedger.findFirst.mockResolvedValue(null);

      const result = await addCredits({
        userId: 'user-1',
        amount: 50,
        source: 'monthly_reset',
      });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(100);
    });

    it('should fail when amount is 0 or negative', async () => {
      const result = await addCredits({
        userId: 'user-1',
        amount: 0,
        source: 'test',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('greater than 0');
    });

    it('should detect duplicate within 5 minutes', async () => {
      mockPrisma.creditsLedger.findFirst.mockResolvedValue({
        id: 'existing-1',
        balance: 100,
      });

      const result = await addCredits({
        userId: 'user-1',
        amount: 50,
        source: 'monthly_reset',
        referenceId: 'ref-1',
      });

      expect(result.success).toBe(true);
      expect(result.duplicate).toBe(true);
    });

    it('should fail when user is not found', async () => {
      mockPrisma.creditsLedger.findFirst.mockResolvedValue(null);
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const result = await addCredits({
        userId: 'nonexistent',
        amount: 50,
        source: 'monthly_reset',
      });

      expect(result.success).toBe(false);
    });
  });

  // ── getCreditBalance ──────────────────────────────────────────

  describe('getCreditBalance', () => {
    it('should return correct balance breakdown', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        credits: 150,
        creditsMonthly: 100,
        rolloverCredits: 30,
        plan: 'pro',
      });
      mockPrisma.creditAddon.findMany.mockResolvedValue([
        { credits: 20, expiresAt: new Date(Date.now() + 86400000) },
      ]);

      const balance = await getCreditBalance('user-1');

      expect(balance.total).toBe(150);
      expect(balance.monthly).toBe(100);
      expect(balance.rollover).toBe(30);
      expect(balance.addons).toBe(20);
      expect(balance.plan).toBe('pro');
    });

    it('should return zeros for nonexistent user', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const balance = await getCreditBalance('nonexistent');

      expect(balance.total).toBe(0);
      expect(balance.monthly).toBe(0);
      expect(balance.rollover).toBe(0);
      expect(balance.addons).toBe(0);
      expect(balance.plan).toBe('free');
    });
  });

  // ── checkCreditSufficiency ────────────────────────────────────

  describe('checkCreditSufficiency', () => {
    it('should return sufficient when balance >= amount', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50 });

      const result = await checkCreditSufficiency('user-1', 10);

      expect(result.sufficient).toBe(true);
      expect(result.balance).toBe(50);
      expect(result.shortfall).toBe(0);
    });

    it('should return insufficient when balance < amount', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 5 });

      const result = await checkCreditSufficiency('user-1', 10);

      expect(result.sufficient).toBe(false);
      expect(result.shortfall).toBe(5);
    });

    it('should handle nonexistent user', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const result = await checkCreditSufficiency('nonexistent', 10);

      expect(result.sufficient).toBe(false);
      expect(result.balance).toBe(0);
      expect(result.shortfall).toBe(10);
    });
  });

  // ── refundCredits ──────────────────────────────────────────────

  describe('refundCredits', () => {
    it('should refund credits successfully', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 45 });
      mockPrisma.user.update.mockResolvedValue({ credits: 46 });
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: { userId: string; action: string; credits: number; balance: number } }) => {
        return { id: 'refund-1', ...args.data };
      });

      const result = await refundCredits({
        userId: 'user-1',
        amount: 1,
        originalAction: 'lead_discovery',
      });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(46);
    });

    it('should fail when refund amount is 0 or negative', async () => {
      const result = await refundCredits({
        userId: 'user-1',
        amount: -1,
        originalAction: 'lead_discovery',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('greater than 0');
    });

    it('persists the refund:<key> idempotencyKey column for the DB UNIQUE backstop', async () => {
      mockPrisma.user.update.mockResolvedValue({ credits: 50 });
      mockPrisma.creditsLedger.findFirst.mockResolvedValue(null);
      let written: Record<string, unknown> | null = null;
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: Record<string, unknown> }) => {
        written = { id: 'ledger-refund-col-1', ...args.data };
        return written;
      });

      const result = await refundCredits({
        userId: 'user-1',
        amount: 1,
        originalAction: 'lead_discovery',
        idempotencyKey: 'key-refund-col',
      });

      expect(result.success).toBe(true);
      expect(written!.idempotencyKey).toBe('refund:key-refund-col');
      expect(written!.action).toBe('lead_discovery_refund_idempotent_key-refund-col');
    });

    it('reports alreadyProcessed when a concurrent duplicate refund loses the DB UNIQUE race (P2002)', async () => {
      mockPrisma.user.update.mockResolvedValue({ credits: 50 });
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(null);
      mockPrisma.creditsLedger.create.mockRejectedValueOnce(
        Object.assign(new Error('Unique constraint failed on the fields: (`userId`, `idempotencyKey`)'), { code: 'P2002' })
      );
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce({
        id: 'ledger-refund-winner',
        balance: 50,
        idempotencyKey: 'refund:key-refund-race',
      });

      const result = await refundCredits({
        userId: 'user-1',
        amount: 1,
        originalAction: 'lead_discovery',
        idempotencyKey: 'key-refund-race',
      });

      expect(result.success).toBe(true);
      expect(result.alreadyProcessed).toBe(true);
      expect(result.ledgerEntryId).toBe('ledger-refund-winner');
      expect(result.newBalance).toBe(50);
    });
  });

  // ── addCreditAddon ─────────────────────────────────────────────

  describe('addCreditAddon', () => {
    it('should add credits from addon purchase', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50 });
      mockPrisma.user.update.mockResolvedValue({ credits: 150 });
      mockPrisma.creditAddon.create.mockImplementation((args: { data: Record<string, unknown> }) => ({
        id: 'addon-1',
        ...args.data,
      }));
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: Record<string, unknown> }) => ({
        id: 'addon-ledger-1',
        ...args.data,
      }));

      const result = await addCreditAddon({
        userId: 'user-1',
        credits: 100,
        pricePaid: 10,
        currency: 'USD',
      });

      expect(result.success).toBe(true);
      expect(result.newBalance).toBe(150);
      expect(result.addonId).toBe('addon-1');
    });
  });

  // ── getActionCost / getAllCreditCosts ──────────────────────────

  describe('utility functions', () => {
    it('getActionCost returns correct cost for known action', () => {
      expect(getActionCost('lead_discovery')).toBe(1);
      // NOTE: `src/lib/credit-service.ts` is the RUNTIME source of truth for
      // billing (discovery/enrichment import CREDIT_COSTS from it). The older
      // `src/lib/credit-costs.ts` copy diverges (1.5); this assertion pins the
      // value that is actually charged at runtime so tests cannot silently
      // assert a cost the user is never billed.
      expect(getActionCost('deep_analysis')).toBe(5);
    });

    it('getActionCost returns 0 for unknown action', () => {
      expect(getActionCost('unknown' as 'lead_discovery')).toBe(0);
    });

    it('getAllCreditCosts returns a copy', () => {
      const costs = getAllCreditCosts();
      expect(costs.lead_discovery).toBe(1);
      expect(Object.keys(costs)).toHaveLength(8);
    });
  });

  // ── Idempotency WRITE-PATH regression (double-charge prevention) ──
  // Root-cause regression guard: the ledger row MUST be written under the same
  // composite action label that the pre-check looks for. The historical bug was
  // that the write used the plain action, so the lookup never matched and a
  // replay/retry double-charged. The read-side-only mocks above could never
  // catch it, so these tests pin the write side explicitly.

  describe('idempotency write-path regression', () => {
    it('writes the deduction under the composite idempotent action and replays return alreadyProcessed without a second charge', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50, plan: 'free' });
      mockPrisma.user.update.mockResolvedValue({ credits: 49 });

      // First call: no existing ledger row, then capture what was written.
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(null);
      let written: { id: string; userId: string; action: string; credits: number; balance: number } | null = null;
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: { userId: string; action: string; credits: number; balance: number } }) => {
        written = { id: 'ledger-idem-1', ...args.data };
        return written;
      });

      const first = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
        referenceId: 'job-1',
        idempotencyKey: 'job-1:lead:3',
      });

      expect(first.success).toBe(true);
      expect(first.alreadyProcessed).toBeUndefined();
      // THE REGRESSION: the row must be written under the composite label
      // (`${action}_idempotent_${key}`) that the pre-check queries.
      expect(written!.action).toBe('lead_discovery_idempotent_job-1:lead:3');
      expect(mockPrisma.creditsLedger.create).toHaveBeenCalledTimes(1);

      // Replay with the same key: the pre-check must now MATCH the written row
      // and no second deduction may occur.
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(written);
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 49, plan: 'free' });

      const replay = await deductCredits({
        userId: 'user-1',
        action: 'lead_discovery',
        cost: 1,
        referenceId: 'job-1',
        idempotencyKey: 'job-1:lead:3',
      });

      expect(replay.success).toBe(true);
      expect(replay.alreadyProcessed).toBe(true);
      expect(replay.newBalance).toBe(49);
      expect(mockPrisma.creditsLedger.create).toHaveBeenCalledTimes(1); // still exactly one charge
    });

    it('writes the refund under the composite idempotent action and replays return alreadyProcessed without a second refund', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 49 });
      mockPrisma.user.update.mockResolvedValue({ credits: 50 });

      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(null);
      let written: { id: string; action: string; credits: number; balance: number } | null = null;
      mockPrisma.creditsLedger.create.mockImplementation((args: { data: { userId: string; action: string; credits: number; balance: number } }) => {
        written = { id: 'ledger-refund-1', ...args.data };
        return written;
      });

      const first = await refundCredits({
        userId: 'user-1',
        amount: 1,
        originalAction: 'lead_discovery',
        referenceId: 'job-1',
        idempotencyKey: 'job-1:lead:3:refund',
      });

      expect(first.success).toBe(true);
      expect(first.alreadyProcessed).toBeUndefined();
      expect(written!.action).toBe('lead_discovery_refund_idempotent_job-1:lead:3:refund');
      expect(mockPrisma.creditsLedger.create).toHaveBeenCalledTimes(1);

      // Replay: pre-check matches the written row → no second refund.
      mockPrisma.creditsLedger.findFirst.mockResolvedValueOnce(written);
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50 });

      const replay = await refundCredits({
        userId: 'user-1',
        amount: 1,
        originalAction: 'lead_discovery',
        referenceId: 'job-1',
        idempotencyKey: 'job-1:lead:3:refund',
      });

      expect(replay.success).toBe(true);
      expect(replay.alreadyProcessed).toBe(true);
      expect(mockPrisma.creditsLedger.create).toHaveBeenCalledTimes(1); // still exactly one refund
    });

    it('plain deductions (no key) keep writing the plain action label', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({ credits: 50, plan: 'free' });
      mockPrisma.user.update.mockResolvedValue({ credits: 49 });
      mockPrisma.creditsLedger.create.mockResolvedValue({ id: 'ledger-plain' });

      await deductCredits({ userId: 'user-1', action: 'lead_discovery', cost: 1 });

      expect(mockPrisma.creditsLedger.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ action: 'lead_discovery' }) })
      );
    });
  });
});
