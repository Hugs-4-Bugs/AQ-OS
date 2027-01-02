// ═══════════════════════════════════════════════════════════════════
// NEW-12 Unit Tests — Retention Policy Service
//
// Mocked-DB convention (vi.hoisted + vi.mock('@/lib/db')). Verifies:
//   - policy catalog integrity (categories, protected flags, rationale)
//   - dryRun default NEVER deletes
//   - bounded deletes (max 1000 per model per call)
//   - protected models (AuditLog, billing/credit ledger) rejected
//   - cutoff computation
//   - purge action recorded in the audit chain
//   - sample bounded to 20 ids
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const makeDelegate = () => ({
    count: vi.fn().mockResolvedValue(0),
    findMany: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  });
  const mockDb = {
    apiKeyUsage: makeDelegate(),
    aiUsageEvent: makeDelegate(),
    scrapingMetric: makeDelegate(),
    communication: makeDelegate(),
    meetingIntelligence: makeDelegate(),
    emailVerification: makeDelegate(),
    aiChatSession: makeDelegate(),
    auditLog: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: 'audit-created-1', sequence: 1 }),
      count: vi.fn().mockResolvedValue(0),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  return { mockDb };
});

vi.mock('@/lib/db', () => ({ db: mockDb }));

import {
  RETENTION_POLICIES,
  getRetentionPolicyList,
  applyRetention,
  MAX_DELETE_PER_CALL,
  SAMPLE_LIMIT,
  PROTECTED_MODELS,
} from '@/lib/security/retention-policy-service';

const NOW = new Date('2026-12-30T12:00:00.000Z');

function ids(n: number): { id: string }[] {
  return Array.from({ length: n }, (_, i) => ({ id: `row-${i}` }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.auditLog.findFirst.mockResolvedValue(null);
  mockDb.auditLog.create.mockResolvedValue({ id: 'audit-created-1', sequence: 1 });
});

describe('NEW-12 retention — policy catalog integrity', () => {
  it('catalog contains the required categories with days and rationale', () => {
    expect(RETENTION_POLICIES.audit_logs.retentionDays).toBe(365);
    expect(RETENTION_POLICIES.telemetry_events.retentionDays).toBe(90);
    expect(RETENTION_POLICIES.communications_content.retentionDays).toBe(730);
    expect(RETENTION_POLICIES.meeting_intelligence_facts.retentionDays).toBe(730);
  });

  it('every catalog entry has a non-empty rationale and description', () => {
    for (const policy of getRetentionPolicyList()) {
      expect(policy.rationale.trim().length).toBeGreaterThan(0);
      expect(policy.description.trim().length).toBeGreaterThan(0);
      expect(policy.retentionDays).toBeGreaterThan(0);
    }
  });

  it('audit_logs and billing_records are the PROTECTED categories', () => {
    expect(RETENTION_POLICIES.audit_logs.protected).toBe(true);
    expect(RETENTION_POLICIES.billing_records.protected).toBe(true);
    expect(RETENTION_POLICIES.telemetry_events.protected).toBe(false);
    expect(RETENTION_POLICIES.communications_content.protected).toBe(false);
  });

  it('PROTECTED_MODELS includes AuditLog and the billing/credit ledger', () => {
    expect(PROTECTED_MODELS).toContain('AuditLog');
    expect(PROTECTED_MODELS).toContain('CreditsLedger');
    expect(PROTECTED_MODELS).toContain('PaymentOrder');
    expect(PROTECTED_MODELS).toContain('Invoice');
    expect(PROTECTED_MODELS).toContain('Subscription');
  });

  it('audit_logs and billing_records contain only protected models', () => {
    for (const category of ['audit_logs', 'billing_records']) {
      for (const binding of RETENTION_POLICIES[category].models) {
        expect(PROTECTED_MODELS).toContain(binding.model);
      }
    }
  });

  it('purgeable categories bind models with real timestamp fields (catalog/schema match)', async () => {
    for (const policy of getRetentionPolicyList()) {
      if (policy.protected) continue;
      const result = await applyRetention({ category: policy.category, dryRun: true, now: NOW });
      expect(
        result.ok,
        `category ${policy.category} should validate against the schema: ${result.error ?? ''}`,
      ).toBe(true);
    }
  });

  it('documents the bounded-delete and sample limits', () => {
    expect(MAX_DELETE_PER_CALL).toBe(1000);
    expect(SAMPLE_LIMIT).toBe(20);
  });
});

describe('NEW-12 retention — dryRun default NEVER deletes', () => {
  it('dryRun defaults to true and performs no deleteMany calls', async () => {
    mockDb.communication.count.mockResolvedValue(5);
    mockDb.communication.findMany.mockResolvedValue(ids(5));

    const result = await applyRetention({ category: 'communications_content', now: NOW });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.deletedCount).toBe(0);
    expect(mockDb.communication.deleteMany).not.toHaveBeenCalled();
  });

  it('dryRun: true explicitly performs no deletes', async () => {
    mockDb.apiKeyUsage.count.mockResolvedValue(3);
    mockDb.apiKeyUsage.findMany.mockResolvedValue(ids(3));

    const result = await applyRetention({
      category: 'telemetry_events',
      dryRun: true,
      now: NOW,
    });

    expect(result.ok).toBe(true);
    expect(result.deletedCount).toBe(0);
    for (const delegate of [mockDb.apiKeyUsage, mockDb.aiUsageEvent, mockDb.scrapingMetric]) {
      expect(delegate.deleteMany).not.toHaveBeenCalled();
    }
  });

  it('dryRun still returns the would-delete set (matchedCount + sample)', async () => {
    mockDb.communication.count.mockResolvedValue(7);
    mockDb.communication.findMany.mockResolvedValue(ids(7));

    const result = await applyRetention({ category: 'communications_content', now: NOW });

    expect(result.matchedCount).toBe(7);
    expect(result.sample).toHaveLength(7);
    expect(result.sample[0]).toBe('row-0');
    expect(result.deletedCount).toBe(0);
  });
});

describe('NEW-12 retention — bounded execution', () => {
  it('dryRun:false deletes at most MAX_DELETE_PER_CALL rows per model', async () => {
    const matched = 2500;
    mockDb.communication.count.mockResolvedValue(matched);
    // findMany returns the sample first, then the bounded delete id set.
    mockDb.communication.findMany
      .mockResolvedValueOnce(ids(SAMPLE_LIMIT)) // sample query
      .mockResolvedValueOnce(ids(MAX_DELETE_PER_CALL)); // bounded delete query
    mockDb.communication.deleteMany.mockResolvedValue({ count: MAX_DELETE_PER_CALL });

    const result = await applyRetention({
      category: 'communications_content',
      dryRun: false,
      now: NOW,
      actorId: 'admin-1',
    });

    expect(result.ok).toBe(true);
    expect(result.matchedCount).toBe(matched);
    expect(result.deletedCount).toBe(MAX_DELETE_PER_CALL);

    const deleteCall = mockDb.communication.deleteMany.mock.calls[0][0] as {
      where: { id: { in: string[] } };
    };
    expect(deleteCall.where.id.in).toHaveLength(MAX_DELETE_PER_CALL);

    // The audit chain records the purge action itself.
    expect(mockDb.auditLog.create).toHaveBeenCalled();
    const auditData = (mockDb.auditLog.create.mock.calls[0][0] as { data: { action: string; securityEventType: string } }).data;
    expect(auditData.action).toBe('retention_purge_executed');
    expect(auditData.securityEventType).toBe('retention_purge');
  });

  it('the purge action is audited with the full context (category, counts, bounds)', async () => {
    mockDb.apiKeyUsage.count.mockResolvedValue(2);
    mockDb.apiKeyUsage.findMany.mockResolvedValue(ids(2));
    mockDb.apiKeyUsage.deleteMany.mockResolvedValue({ count: 2 });
    mockDb.aiUsageEvent.count.mockResolvedValue(0);
    mockDb.aiUsageEvent.findMany.mockResolvedValue([]);
    mockDb.scrapingMetric.count.mockResolvedValue(0);
    mockDb.scrapingMetric.findMany.mockResolvedValue([]);

    const result = await applyRetention({
      category: 'telemetry_events',
      dryRun: false,
      now: NOW,
      actorId: 'admin-42',
    });

    expect(result.auditRecorded).toBe(true);
    expect(mockDb.auditLog.create).toHaveBeenCalledTimes(1);
    const auditData = (mockDb.auditLog.create.mock.calls[0][0] as {
      data: { userId: string; details: string };
    }).data;
    expect(auditData.userId).toBe('admin-42');
    const details = JSON.parse(auditData.details);
    expect(details.category).toBe('telemetry_events');
    expect(details.dryRun).toBe(false);
    expect(details.maxDeletePerCall).toBe(MAX_DELETE_PER_CALL);
    expect(details.deletedCount).toBe(2);
  });

  it('the sample is bounded to 20 ids even when more rows match', async () => {
    mockDb.communication.count.mockResolvedValue(500);
    mockDb.communication.findMany.mockResolvedValue(ids(500));

    const result = await applyRetention({ category: 'communications_content', now: NOW });

    expect(result.sample.length).toBeLessThanOrEqual(SAMPLE_LIMIT);
  });

  it('computes the cutoff from retentionDays (now - days)', async () => {
    mockDb.communication.count.mockResolvedValue(0);
    mockDb.communication.findMany.mockResolvedValue([]);

    const result = await applyRetention({ category: 'communications_content', now: NOW });

    // 730 days before 2026-12-30 → 2024-12-31 (leap-safe day arithmetic).
    const expectedCutoff = new Date(NOW.getTime() - 730 * 24 * 60 * 60 * 1000);
    expect(result.cutoff?.toISOString()).toBe(expectedCutoff.toISOString());

    const findCall = mockDb.communication.findMany.mock.calls[0][0] as {
      where: { createdAt: { lt: Date } };
    };
    expect(findCall.where.createdAt.lt.getTime()).toBe(expectedCutoff.getTime());
  });

  it('email_verification_cache uses checkedAt (the model has no createdAt)', async () => {
    mockDb.emailVerification.count.mockResolvedValue(1);
    mockDb.emailVerification.findMany.mockResolvedValue(ids(1));

    const result = await applyRetention({ category: 'email_verification_cache', now: NOW });

    expect(result.ok).toBe(true);
    const findCall = mockDb.emailVerification.findMany.mock.calls[0][0] as {
      where: Record<string, { lt: Date }>;
    };
    expect(findCall.where['checkedAt']).toBeDefined();
    expect(findCall.where['createdAt']).toBeUndefined();
  });
});

describe('NEW-12 retention — protected models are never purged', () => {
  it('audit_logs purge is refused with an honest validation error', async () => {
    const result = await applyRetention({ category: 'audit_logs', dryRun: false, now: NOW });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/PROTECTED/i);
    expect(result.error).toMatch(/never purged/i);
    expect(result.deletedCount).toBe(0);
    expect(mockDb.auditLog.deleteMany).not.toHaveBeenCalled();
  });

  it('billing_records purge is refused with an honest validation error', async () => {
    const result = await applyRetention({ category: 'billing_records', dryRun: false, now: NOW });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/PROTECTED/i);
    // No financial delegate was ever touched (none is even mocked — any
    // attempt would throw and surface as a different error).
    expect(result.deletedCount).toBe(0);
  });

  it('dryRun on protected categories is refused too (no would-delete set)', async () => {
    const result = await applyRetention({ category: 'audit_logs', dryRun: true, now: NOW });
    expect(result.ok).toBe(false);
    expect(result.cutoff).toBeNull();
  });

  it('unknown category is refused with the available category list', async () => {
    const result = await applyRetention({ category: 'not_a_category' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Unknown retention category/);
    expect(result.error).toContain('telemetry_events');
  });

  it('missing category is refused', async () => {
    const result = await applyRetention({ category: '' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/category is required/i);
  });
});
