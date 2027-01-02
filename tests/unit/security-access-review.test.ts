// ═══════════════════════════════════════════════════════════════════
// NEW-12 Unit Tests — Access Review Service + Enterprise Evidence Pack
//
// Mocked-DB convention (vi.hoisted + vi.mock('@/lib/db')). Verifies:
//   - rule-based findings (never-expiring keys, old sessions, stale
//     elevated accounts, super_admin without MFA)
//   - elevated accounts listed from REAL models (User.role, OrgMember.role)
//   - no invented data when the DB is empty
//   - evidence pack assembly: file-existence verification, honest
//     notImplemented list, EXACT certification string, disclaimer text
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDb } = vi.hoisted(() => {
  const mockDb = {
    user: { findMany: vi.fn().mockResolvedValue([]) },
    orgMember: { findMany: vi.fn().mockResolvedValue([]) },
    apiKey: { findMany: vi.fn().mockResolvedValue([]) },
    userSession: { findMany: vi.fn().mockResolvedValue([]) },
    mfaConfig: { findMany: vi.fn().mockResolvedValue([]) },
    sensitiveActionConfirmation: { count: vi.fn().mockResolvedValue(0) },
    auditLog: { count: vi.fn().mockResolvedValue(0) },
  };
  return { mockDb };
});

vi.mock('@/lib/db', () => ({ db: mockDb }));

import { getAccessReview } from '@/lib/security/access-review-service';
import {
  getEnterpriseEvidencePack,
  ENTERPRISE_READINESS_DISCLOSURES,
  CERTIFICATIONS_STATEMENT,
} from '@/lib/security/enterprise-evidence';

const NOW = new Date('2026-12-30T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.user.findMany.mockResolvedValue([]);
  mockDb.orgMember.findMany.mockResolvedValue([]);
  mockDb.apiKey.findMany.mockResolvedValue([]);
  mockDb.userSession.findMany.mockResolvedValue([]);
  mockDb.mfaConfig.findMany.mockResolvedValue([]);
  mockDb.sensitiveActionConfirmation.count.mockResolvedValue(0);
  mockDb.auditLog.count.mockResolvedValue(0);
});

describe('NEW-12 access review — rule-based findings', () => {
  it('flags a never-expiring API key as HIGH with a rotation recommendation', async () => {
    mockDb.apiKey.findMany.mockResolvedValue([
      {
        id: 'key-1',
        keyPrefix: 'aq_live_',
        userId: 'user-1',
        name: 'integration key',
        createdAt: daysAgo(200),
        expiresAt: null,
        status: 'active',
        isActive: true,
        revokedAt: null,
      },
    ]);

    const review = await getAccessReview({ now: NOW });
    const finding = review.findings.find((f) => f.code === 'never_expiring_api_key');

    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('high');
    expect(finding!.recommendation).toMatch(/rotate|expiry/i);
    expect(finding!.detail).toContain('integration key');
    // keyPrefix is display-safe; the key material never appears.
    expect(finding!.detail).toContain('aq_live_');

    const keyEntry = review.apiKeys[0];
    expect(keyEntry.flag).toBe('never_expiring');
    expect(keyEntry.expiresWithinDays).toBeNull();
    expect(keyEntry.ageDays).toBe(200);
  });

  it('flags an expired-but-still-active API key as HIGH', async () => {
    mockDb.apiKey.findMany.mockResolvedValue([
      {
        id: 'key-2',
        keyPrefix: 'aq_live_',
        userId: 'user-1',
        name: 'stale key',
        createdAt: daysAgo(400),
        expiresAt: daysAgo(10),
        status: 'active',
        isActive: true,
        revokedAt: null,
      },
    ]);

    const review = await getAccessReview({ now: NOW });
    const finding = review.findings.find((f) => f.code === 'expired_api_key_active');

    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('high');
    expect(review.apiKeys[0].flag).toBe('expired_active');
    expect(review.apiKeys[0].expiresWithinDays).toBeLessThan(0);
  });

  it('flags a key expiring soon as LOW', async () => {
    mockDb.apiKey.findMany.mockResolvedValue([
      {
        id: 'key-3',
        keyPrefix: 'aq_test_',
        userId: 'user-1',
        name: 'soon key',
        createdAt: daysAgo(60),
        expiresAt: new Date(NOW.getTime() + 15 * DAY),
        status: 'active',
        isActive: true,
        revokedAt: null,
      },
    ]);

    const review = await getAccessReview({ now: NOW });
    const finding = review.findings.find((f) => f.code === 'api_key_expiring_soon');

    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('low');
    expect(review.apiKeys[0].flag).toBe('expiring_soon');
    expect(review.apiKeys[0].expiresWithinDays).toBe(15);
  });

  it('a well-managed key with future expiry yields no key finding', async () => {
    mockDb.apiKey.findMany.mockResolvedValue([
      {
        id: 'key-4',
        keyPrefix: 'aq_live_',
        userId: 'user-1',
        name: 'good key',
        createdAt: daysAgo(10),
        expiresAt: new Date(NOW.getTime() + 120 * DAY),
        status: 'active',
        isActive: true,
        revokedAt: null,
      },
    ]);

    const review = await getAccessReview({ now: NOW });
    expect(review.apiKeys[0].flag).toBe('ok');
    expect(review.findings.filter((f) => f.code.startsWith('api_key'))).toEqual([]);
  });

  it('flags a long-lived non-revoked session as MEDIUM', async () => {
    mockDb.userSession.findMany.mockResolvedValue([
      { id: 'sess-old', userId: 'user-1', createdAt: daysAgo(45), expiresAt: daysAgo(-10) },
      { id: 'sess-new', userId: 'user-1', createdAt: daysAgo(2), expiresAt: daysAgo(-28) },
    ]);

    const review = await getAccessReview({ now: NOW });
    const findings = review.findings.filter((f) => f.code === 'long_lived_session');

    expect(findings).toHaveLength(1);
    expect(findings[0].severity).toBe('medium');
    expect(findings[0].detail).toContain('sess-old');
    expect(review.sessionSignals).toEqual({
      activeSessions: 2,
      longLivedSessions: 1,
      oldestActiveSessionDays: 45,
    });
  });

  it('flags a stale elevated account (no login for 90+ days) as MEDIUM', async () => {
    mockDb.user.findMany.mockResolvedValue([
      {
        id: 'admin-idle',
        role: 'admin',
        createdAt: daysAgo(400),
        isActive: true,
        lastLoginAt: daysAgo(120),
      },
    ]);

    const review = await getAccessReview({ now: NOW });
    const finding = review.findings.find((f) => f.code === 'stale_elevated_account');

    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('medium');
    expect(finding!.detail).toContain('admin-idle');
  });

  it('flags a super_admin without MFA as HIGH', async () => {
    mockDb.user.findMany.mockResolvedValue([
      {
        id: 'super-1',
        role: 'super_admin',
        createdAt: daysAgo(30),
        isActive: true,
        lastLoginAt: daysAgo(1),
      },
    ]);
    mockDb.mfaConfig.findMany.mockResolvedValue([]); // no MFA enabled anywhere

    const review = await getAccessReview({ now: NOW });
    const finding = review.findings.find((f) => f.code === 'super_admin_without_mfa');

    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('high');
    expect(finding!.detail).toContain('super-1');
  });

  it('does NOT flag a super_admin who has MFA enabled', async () => {
    mockDb.user.findMany.mockResolvedValue([
      {
        id: 'super-2',
        role: 'super_admin',
        createdAt: daysAgo(30),
        isActive: true,
        lastLoginAt: daysAgo(1),
      },
    ]);
    mockDb.mfaConfig.findMany.mockResolvedValue([{ userId: 'super-2' }]);

    const review = await getAccessReview({ now: NOW });
    expect(review.findings.find((f) => f.code === 'super_admin_without_mfa')).toBeUndefined();
  });
});

describe('NEW-12 access review — elevated accounts from real models', () => {
  it('lists elevated accounts from User.role and OrgMember.role with sources', async () => {
    mockDb.user.findMany.mockResolvedValue([
      { id: 'u-super', role: 'super_admin', createdAt: daysAgo(100), isActive: true, lastLoginAt: daysAgo(1) },
      { id: 'u-support', role: 'support', createdAt: daysAgo(80), isActive: true, lastLoginAt: daysAgo(2) },
    ]);
    mockDb.orgMember.findMany.mockResolvedValue([
      { userId: 'u-owner', role: 'owner', joinedAt: daysAgo(300) },
      { userId: 'u-orgadmin', role: 'admin', joinedAt: daysAgo(50) },
    ]);

    const review = await getAccessReview({ now: NOW });

    expect(review.elevatedAccounts).toHaveLength(4);
    const sources = review.elevatedAccounts.map((a) => a.source);
    expect(sources.filter((s) => s === 'User.role')).toHaveLength(2);
    expect(sources.filter((s) => s === 'OrgMember.role')).toHaveLength(2);

    const orgOwner = review.elevatedAccounts.find((a) => a.userId === 'u-owner');
    expect(orgOwner!.role).toBe('owner');
    expect(orgOwner!.since).toBe(daysAgo(300).toISOString());
  });

  it('queries elevated roles with the documented role filters', async () => {
    await getAccessReview({ now: NOW });

    const userArgs = mockDb.user.findMany.mock.calls[0][0] as { where: { role: { in: string[] } } };
    expect(userArgs.where.role.in).toContain('super_admin');
    expect(userArgs.where.role.in).toContain('owner');
    expect(userArgs.where.role.in).not.toContain('member');

    const memberArgs = mockDb.orgMember.findMany.mock.calls[0][0] as {
      where: { role: { in: string[] }; status: string };
    };
    expect(memberArgs.where.role.in).toEqual(['owner', 'admin']);
    expect(memberArgs.where.status).toBe('active');
  });

  it('reports session/confirmation/audit signals from real data', async () => {
    mockDb.userSession.findMany.mockResolvedValue([
      { id: 's1', userId: 'u1', createdAt: daysAgo(3), expiresAt: daysAgo(-27) },
    ]);
    mockDb.sensitiveActionConfirmation.count.mockResolvedValue(4);
    mockDb.auditLog.count.mockResolvedValueOnce(1000); // total
    mockDb.auditLog.count.mockResolvedValueOnce(120); // in period
    mockDb.auditLog.count.mockResolvedValueOnce(7); // high/critical in period

    const review = await getAccessReview({ now: NOW });

    expect(review.sensitiveConfirmationsInPeriod).toBe(4);
    expect(review.auditSummary).toEqual({ totalEvents: 1000, eventsInPeriod: 120, highOrCriticalInPeriod: 7 });
    expect(review.sessionSignals.activeSessions).toBe(1);
  });

  it('review period is reported with start/end/days', async () => {
    const review = await getAccessReview({ periodDays: 30, now: NOW });
    expect(review.reviewPeriod.days).toBe(30);
    expect(review.reviewPeriod.end).toBe(NOW.toISOString());
    expect(review.reviewPeriod.start).toBe(daysAgo(30).toISOString());
  });
});

describe('NEW-12 access review — no invented data when DB is empty', () => {
  it('empty DB yields empty lists and empty findings (not zeros-as-if-scanned)', async () => {
    const review = await getAccessReview({ now: NOW });

    expect(review.elevatedAccounts).toEqual([]);
    expect(review.apiKeys).toEqual([]);
    expect(review.findings).toEqual([]);
    expect(review.sessionSignals).toEqual({
      activeSessions: 0,
      longLivedSessions: 0,
      oldestActiveSessionDays: null,
    });
    // The summary still reports what was queried (real zeros with an honesty note).
    expect(review.notes.length).toBeGreaterThan(0);
    expect(review.notes[0]).toMatch(/rule-based|read from the live database/i);
  });

  it('a failed query is reported as a note, not as fabricated data', async () => {
    mockDb.apiKey.findMany.mockRejectedValue(new Error('table locked'));
    const review = await getAccessReview({ now: NOW });

    expect(review.apiKeys).toEqual([]);
    expect(review.findings.filter((f) => f.code.includes('api_key'))).toEqual([]);
    const note = review.notes.find((n) => n.includes('API keys could not be read'));
    expect(note).toBeDefined();
    expect(note).toContain('table locked');
  });

  it('a failed MFA read does not fabricate super_admin_without_mfa findings', async () => {
    mockDb.user.findMany.mockResolvedValue([
      { id: 'super-9', role: 'super_admin', createdAt: daysAgo(10), isActive: true, lastLoginAt: daysAgo(1) },
    ]);
    mockDb.mfaConfig.findMany.mockRejectedValue(new Error('mfa table locked'));

    const review = await getAccessReview({ now: NOW });
    expect(review.findings.find((f) => f.code === 'super_admin_without_mfa')).toBeUndefined();
    expect(review.notes.find((n) => n.includes('MFA configuration could not be read'))).toBeDefined();
  });
});

describe('NEW-12 enterprise evidence pack assembly', () => {
  it('assembles a pack with the EXACT certifications string', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.certifications).toBe(
      'NONE — this product has no SOC 2 / ISO 27001 / GDPR certification; this pack describes implemented controls only',
    );
    expect(pack.certifications).toBe(CERTIFICATIONS_STATEMENT);
  });

  it('carries the exact readiness-not-certification disclaimer', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.disclosures.readinessNotCertification).toBe(
      ENTERPRISE_READINESS_DISCLOSURES.readinessNotCertification,
    );
    expect(pack.disclosures.readinessNotCertification).toMatch(
      /NOT obtained SOC 2, ISO 27001, or GDPR certification/,
    );
    expect(pack.disclosures.readinessNotCertification).not.toMatch(/is SOC 2 certified/i);
  });

  it('includes an honest notImplemented list with [STATUS: GAP] reasons', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.notImplemented.length).toBeGreaterThanOrEqual(6);
    const whats = pack.notImplemented.map((n) => n.what).join(' | ');
    expect(whats).toContain('SOC 2 / ISO 27001 / GDPR certification');
    expect(whats).toContain('Full-disk / volume encryption');
    const gapReasons = pack.notImplemented.filter((n) => n.honestReason.includes('[STATUS: GAP]'));
    expect(gapReasons.length).toBeGreaterThanOrEqual(4);
  });

  it('verifies every evidence file against the real repo root (no omissions)', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.verification.omitted).toEqual([]);
    expect(pack.verification.verifiedEvidenceFiles).toBeGreaterThan(30);
    // Every implemented item kept at least one verified file.
    for (const area of pack.controls) {
      for (const item of area.implemented) {
        expect(item.evidence.length).toBeGreaterThan(0);
      }
    }
  });

  it('honestly omits unverifiable evidence files when the repo root is wrong', () => {
    const pack = getEnterpriseEvidencePack({ repoRoot: '/tmp/does-not-exist-aqos' });
    expect(pack.verification.omitted.length).toBeGreaterThan(30);
    expect(pack.verification.verifiedEvidenceFiles).toBe(0);
    // All control areas survive but with zero implemented items — claims
    // are omitted rather than asserted without evidence.
    for (const area of pack.controls) {
      expect(area.implemented).toEqual([]);
    }
    for (const omission of pack.verification.omitted) {
      expect(omission.reason).toMatch(/not found/i);
    }
  });

  it('keeps the notImplemented and disclosures even when evidence files are missing', () => {
    const pack = getEnterpriseEvidencePack({ repoRoot: '/tmp/does-not-exist-aqos' });
    expect(pack.certifications).toBe(CERTIFICATIONS_STATEMENT);
    expect(pack.notImplemented.length).toBeGreaterThan(0);
    expect(pack.disclosures.readinessNotCertification).toBeTruthy();
  });

  it('embeds the data inventory integrity result and entry count', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.dataInventory.entries).toBe(29);
    expect(pack.dataInventory.integrity.ok).toBe(true);
    expect(pack.dataInventory.integrity.errors).toEqual([]);
  });

  it('embeds the retention policy catalog including the protected categories', () => {
    const pack = getEnterpriseEvidencePack();
    const categories = pack.retentionPolicies.map((p) => p.category);
    expect(categories).toContain('audit_logs');
    expect(categories).toContain('billing_records');
    expect(categories).toContain('telemetry_events');
    const protectedPolicies = pack.retentionPolicies.filter((p) => p.protected);
    expect(protectedPolicies.map((p) => p.category).sort()).toEqual(['audit_logs', 'billing_records']);
  });

  it('embeds an optional access review when provided', () => {
    const review = { reviewPeriod: { start: '', end: '', days: 90 } } as never;
    const pack = getEnterpriseEvidencePack({ accessReview: review });
    expect(pack.accessReview).toBe(review);
    const packWithout = getEnterpriseEvidencePack();
    expect(packWithout.accessReview).toBeUndefined();
  });

  it('scope describes readiness only — never certification language', () => {
    const pack = getEnterpriseEvidencePack();
    expect(pack.scope).toMatch(/Readiness only — not certification/i);
  });
});
