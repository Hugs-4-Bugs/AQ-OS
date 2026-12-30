// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Pre-Send Eligibility (NEW-02)
// Covers: syntax hard-block, verification-invalid hard-block,
// risky/catch_all/unknown as honest warnings (NOT blocks), unified
// suppression (personal + workspace scope + cross-tenant isolation),
// legacy unsubscribe + hard-bounce blocking, duplicate-recipient
// prevention + skip flag, suppress/unsuppress helpers.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/email/verification-service', () => ({
  verifyEmailAddress: vi.fn(),
  isValidEmailSyntax: (email: string) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email.trim()),
  normalizeEmail: (email: string) => email.trim().toLowerCase(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    emailSuppression: {
      findFirst: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    emailUnsubscribe: {
      findUnique: vi.fn(),
    },
    emailBounce: {
      findFirst: vi.fn(),
    },
    outreachMessage: {
      findFirst: vi.fn(),
    },
  },
}));

import { checkPreSendEligibility, suppressEmail, unsuppressEmail } from '@/lib/email/pre-send-eligibility';
import { verifyEmailAddress } from '@/lib/email/verification-service';
import { db } from '@/lib/db';

const mockDb = db as any;
const mockVerify = verifyEmailAddress as ReturnType<typeof vi.fn>;

const BASE = {
  email: 'owner@cafe.example',
  userId: 'user-1',
  orgId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockVerify.mockResolvedValue({
    email: BASE.email,
    status: 'valid',
    provider: 'test-provider',
    source: 'provider',
    confidence: 0.9,
    detail: null,
    checkedAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    cached: false,
  });
  mockDb.emailSuppression.findFirst.mockResolvedValue(null);
  mockDb.emailUnsubscribe.findUnique.mockResolvedValue(null);
  mockDb.emailBounce.findFirst.mockResolvedValue(null);
  mockDb.outreachMessage.findFirst.mockResolvedValue(null);
});

describe('syntax gate', () => {
  it('blocks syntactically invalid addresses with no DB work', async () => {
    const res = await checkPreSendEligibility({ ...BASE, email: 'not-an-email' });
    expect(res.eligible).toBe(false);
    expect(res.blocks[0].code).toBe('invalid_syntax');
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockDb.emailSuppression.findFirst).not.toHaveBeenCalled();
  });
});

describe('verification gate', () => {
  it('blocks when verification says invalid', async () => {
    mockVerify.mockResolvedValue({
      email: BASE.email, status: 'invalid', provider: 'test-provider', source: 'provider',
      confidence: 0.99, detail: '{"reason":"mailbox_not_found"}', checkedAt: new Date(),
      expiresAt: null, cached: false,
    });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(false);
    expect(res.blocks.map((b) => b.code)).toContain('verification_invalid');
  });

  it.each([
    ['risky', 'verification_risky'],
    ['catch_all', 'verification_catch_all'],
    ['unknown', 'verification_unknown'],
  ] as const)('%s is a warning, not a block (policy: only invalid blocks)', async (status, code) => {
    mockVerify.mockResolvedValue({
      email: BASE.email, status, provider: 'test-provider', source: 'provider',
      confidence: null, detail: null, checkedAt: new Date(),
      expiresAt: new Date(), cached: false,
    });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(true);
    expect(res.warnings.map((w) => w.code)).toContain(code);
    expect(res.blocks).toHaveLength(0);
  });

  it('skipVerification skips the verification lookup', async () => {
    const res = await checkPreSendEligibility({ ...BASE, skipVerification: true });
    expect(res.eligible).toBe(true);
    expect(res.verification).toBeNull();
    expect(mockVerify).not.toHaveBeenCalled();
  });
});

describe('suppression gate', () => {
  it('blocks a personal suppression entry for the sending user', async () => {
    mockDb.emailSuppression.findFirst.mockResolvedValue({ id: 's1', reason: 'manual' });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(false);
    expect(res.blocks[0].code).toBe('suppressed');
    expect(res.blocks[0].reason).toBe('manual');
  });

  it('blocks a workspace-level suppression entry for a member of that workspace', async () => {
    mockDb.emailSuppression.findFirst.mockResolvedValue({ id: 's1', reason: 'complaint', orgId: 'org-1' });
    const res = await checkPreSendEligibility({ ...BASE, orgId: 'org-1' });
    expect(res.eligible).toBe(false);
    expect(res.blocks[0].reason).toBe('complaint');
  });

  it('does NOT see suppression entries belonging to a different user or workspace', async () => {
    // The where clause must scope by userId / orgId — the mock asserts the filter.
    const res = await checkPreSendEligibility({ ...BASE, orgId: 'org-1' });
    expect(res.eligible).toBe(true);
    const where = mockDb.emailSuppression.findFirst.mock.calls[0][0].where;
    expect(where.email).toBe(BASE.email);
    expect(JSON.stringify(where)).toContain('user-1');
    expect(JSON.stringify(where)).toContain('org-1');
  });

  it('blocks legacy unsubscribe rows (recipient right, global)', async () => {
    mockDb.emailUnsubscribe.findUnique.mockResolvedValue({ id: 'u1', email: BASE.email });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(false);
    expect(res.blocks.map((b) => b.code)).toContain('unsubscribed');
  });

  it('blocks recorded hard bounces', async () => {
    mockDb.emailBounce.findFirst.mockResolvedValue({ id: 'b1', bounceType: 'hard' });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(false);
    expect(res.blocks.map((b) => b.code)).toContain('hard_bounce');
  });
});

describe('duplicate-recipient prevention', () => {
  it('blocks a queued/sent message to the same recipient inside the window', async () => {
    mockDb.outreachMessage.findFirst.mockResolvedValue({ id: 'm1', status: 'queued' });
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(false);
    expect(res.blocks[0].code).toBe('duplicate_recipient');
  });

  it('skipDuplicateCheck bypasses the duplicate query (sequence cadence)', async () => {
    const res = await checkPreSendEligibility({ ...BASE, skipDuplicateCheck: true });
    expect(res.eligible).toBe(true);
    expect(mockDb.outreachMessage.findFirst).not.toHaveBeenCalled();
  });

  it('duplicate query is scoped to the sending user and email channel', async () => {
    await checkPreSendEligibility(BASE);
    const where = mockDb.outreachMessage.findFirst.mock.calls[0][0].where;
    expect(where.userId).toBe('user-1');
    expect(where.channel).toBe('email');
    expect(JSON.stringify(where)).toContain('outbound');
    expect(JSON.stringify(where)).toContain('queued');
  });
});

describe('suppressEmail / unsuppressEmail', () => {
  it('creates a suppression entry once (idempotent on the natural key)', async () => {
    mockDb.emailSuppression.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 's1',
    });
    await suppressEmail({ email: 'Spam@Example.COM ', userId: 'user-1', reason: 'hard_bounce' });
    const createArgs = mockDb.emailSuppression.create.mock.calls[0][0];
    expect(createArgs.data.email).toBe('spam@example.com'); // normalized
    expect(createArgs.data.reason).toBe('hard_bounce');
    expect(createArgs.data.source).toBe('system');
    // Second call finds the existing entry and does not create again.
    await suppressEmail({ email: 'spam@example.com', userId: 'user-1', reason: 'manual' });
    expect(mockDb.emailSuppression.create).toHaveBeenCalledOnce();
  });

  it('unsuppressEmail removes matching entries and reports the count', async () => {
    mockDb.emailSuppression.deleteMany.mockResolvedValue({ count: 1 });
    const count = await unsuppressEmail({ email: 'spam@example.com', userId: 'user-1', orgId: null });
    expect(count).toBe(1);
    const where = mockDb.emailSuppression.deleteMany.mock.calls[0][0].where;
    expect(where.email).toBe('spam@example.com');
    expect(where.userId).toBe('user-1');
    expect(where.orgId).toBeNull();
  });
});

describe('clean recipient', () => {
  it('is eligible with the verification result attached', async () => {
    const res = await checkPreSendEligibility(BASE);
    expect(res.eligible).toBe(true);
    expect(res.blocks).toHaveLength(0);
    expect(res.verification?.status).toBe('valid');
  });
});
