// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Campaign Sender Health (NEW-02)
// Covers: the documented 5%/20 rule matrix (insufficient_data /
// needs_attention / healthy), computation from the real models
// (OutreachMessage + EmailBounce + EmailSuppression), tenant scoping
// on every query, the rule string surfaced verbatim, the not_found
// path, and the honest legacy-campaign path.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db', () => ({
  db: {
    outreachSequence: { findFirst: vi.fn() },
    outreachMessage: { count: vi.fn(), findMany: vi.fn() },
    emailBounce: { count: vi.fn() },
    emailSuppression: { count: vi.fn() },
    acquisitionCampaign: { findFirst: vi.fn() },
  },
}));

import {
  getCampaignHealth,
  CAMPAIGN_HEALTH_RULE,
  HARD_BOUNCE_RATE_THRESHOLD,
  MIN_SENDS_FOR_RATE,
} from '@/lib/email/campaign-health-service';
import { db } from '@/lib/db';

const mockDb = db as any;

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.outreachSequence.findFirst.mockResolvedValue({ id: 'seq-1' });
  mockDb.outreachMessage.findMany.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }]);
  mockDb.outreachMessage.count.mockResolvedValue(0);
  mockDb.emailBounce.count.mockResolvedValue(0);
  mockDb.emailSuppression.count.mockResolvedValue(0);
  mockDb.acquisitionCampaign.findFirst.mockResolvedValue(null);
});

function mockSendsAndBounces(sends: number, bounces: number) {
  mockDb.outreachMessage.count.mockResolvedValue(sends);
  mockDb.emailBounce.count.mockResolvedValue(bounces);
}

describe('the documented product decision', () => {
  it('surfaces the exact rule string', () => {
    expect(CAMPAIGN_HEALTH_RULE).toBe('hard_bounce_rate > 5% with >= 20 sends → needs_attention');
    expect(HARD_BOUNCE_RATE_THRESHOLD).toBe(0.05);
    expect(MIN_SENDS_FOR_RATE).toBe(20);
  });
});

describe('the 5%/20 rule matrix', () => {
  it('fewer than 20 sends → insufficient_data (rate reported as 0, raw ratio still shown)', async () => {
    mockSendsAndBounces(19, 10); // 52% raw — far above 5%, but below the threshold
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('insufficient_data');
    expect(health.hardBounceRate).toBe(0);
    expect(health.rawHardBounceRatio).toBeCloseTo(10 / 19, 10);
    expect(health.rule).toBe(CAMPAIGN_HEALTH_RULE);
  });

  it('zero sends → insufficient_data with a null raw ratio', async () => {
    mockSendsAndBounces(0, 0);
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('insufficient_data');
    expect(health.hardBounceRate).toBe(0);
    expect(health.rawHardBounceRatio).toBeNull();
  });

  it('19 sends and 0 bounces → still insufficient_data (no premature healthy label)', async () => {
    mockSendsAndBounces(19, 0);
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('insufficient_data');
  });

  it('>5% hard bounces with >= 20 sends → needs_attention', async () => {
    mockSendsAndBounces(100, 6); // 6% > 5%
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('needs_attention');
    expect(health.hardBounceRate).toBe(0.06);
  });

  it('exactly 5% with >= 20 sends → healthy (the rule says > 5%)', async () => {
    mockSendsAndBounces(100, 5); // exactly at threshold, not above
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('healthy');
    expect(health.hardBounceRate).toBe(0.05);
  });

  it('below 5% with >= 20 sends → healthy', async () => {
    mockSendsAndBounces(200, 2); // 1%
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.status).toBe('healthy');
    expect(health.hardBounceRate).toBe(0.01);
    expect(health.rawHardBounceRatio).toBe(0.01);
  });

  it('20 sends with 1 bounce (5%) → healthy; 21 sends with 1 bounce (~4.76%) → healthy', async () => {
    mockSendsAndBounces(20, 1);
    expect((await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' })).status).toBe('healthy');

    mockSendsAndBounces(21, 1);
    expect((await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' })).status).toBe('healthy');
  });

  it('the rule string is surfaced on every result', async () => {
    mockSendsAndBounces(50, 0);
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.rule).toBe('hard_bounce_rate > 5% with >= 20 sends → needs_attention');
  });
});

describe('computation from the real models', () => {
  it('sends come from email-channel OutreachMessage rows of the sequence (send statuses)', async () => {
    mockSendsAndBounces(40, 1);
    await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });

    const sendWhere = mockDb.outreachMessage.count.mock.calls[0][0].where;
    expect(sendWhere.userId).toBe('u1');
    expect(sendWhere.channel).toBe('email');
    expect(sendWhere.status.in).toEqual(['sent', 'delivered', 'opened', 'replied', 'bounced']);
    expect(sendWhere.sequenceStep).toEqual({ sequenceId: 'seq-1' });
  });

  it('hard bounces are attributed via EmailBounce.messageId → sequence message ids', async () => {
    mockDb.outreachMessage.findMany.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }]);
    mockSendsAndBounces(60, 2);
    await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });

    const findManyWhere = mockDb.outreachMessage.findMany.mock.calls[0][0].where;
    expect(findManyWhere.userId).toBe('u1');
    expect(findManyWhere.sequenceStep).toEqual({ sequenceId: 'seq-1' });

    const bounceWhere = mockDb.emailBounce.count.mock.calls[0][0].where;
    expect(bounceWhere.userId).toBe('u1');
    expect(bounceWhere.bounceType).toBe('hard');
    expect(bounceWhere.messageId).toEqual({ in: ['m1', 'm2', 'm3'] });
  });

  it('with no messages there is no bounce query at all', async () => {
    mockDb.outreachMessage.findMany.mockResolvedValue([]);
    mockSendsAndBounces(0, 99);
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(mockDb.emailBounce.count).not.toHaveBeenCalled();
    expect(health.hardBounces).toBe(0);
  });

  it('suppression context counts recorded hard-bounce and complaint reasons (user-scoped)', async () => {
    mockSendsAndBounces(30, 0);
    mockDb.emailSuppression.count.mockImplementation(async ({ where }: any) =>
      where.reason === 'hard_bounce' ? 7 : 2
    );
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.suppression).toEqual({ hardBounceSuppressions: 7, complaintSuppressions: 2 });
    for (const call of mockDb.emailSuppression.count.mock.calls) {
      expect(call[0].where.userId).toBe('u1');
    }
  });

  it('documents the attribution limitation and the warmup status honestly', async () => {
    mockSendsAndBounces(25, 0);
    const health = await getCampaignHealth({ sequenceId: 'seq-1', userId: 'u1' });
    expect(health.limitations.join(' ')).toMatch(/EmailBounce\.messageId/i);
    expect(health.limitations.join(' ')).toMatch(/warmup is NOT implemented/i);
    expect(health.limitations.join(' ')).toMatch(/not a deliverability certification/i);
    expect(health.limitations.join(' ')).toMatch(/pre-send gate/i);
    expect(health.dataSources.join(' ')).toMatch(/OutreachMessage/);
    expect(health.dataSources.join(' ')).toMatch(/EmailBounce/);
  });
});

describe('tenant scoping', () => {
  it('every query is scoped by userId', async () => {
    mockSendsAndBounces(30, 1);
    await getCampaignHealth({ sequenceId: 'seq-1', userId: 'owner-9' });
    expect(mockDb.outreachSequence.findFirst.mock.calls[0][0].where).toEqual({ id: 'seq-1', userId: 'owner-9' });
    expect(mockDb.outreachMessage.count.mock.calls[0][0].where.userId).toBe('owner-9');
    expect(mockDb.outreachMessage.findMany.mock.calls[0][0].where.userId).toBe('owner-9');
    expect(mockDb.emailBounce.count.mock.calls[0][0].where.userId).toBe('owner-9');
    expect(mockDb.emailSuppression.count.mock.calls[0][0].where.userId).toBe('owner-9');
  });

  it('a sequence owned by someone else is not_found', async () => {
    mockDb.outreachSequence.findFirst.mockResolvedValue(null);
    const health = await getCampaignHealth({ sequenceId: 'seq-x', userId: 'u1' });
    expect(health.status).toBe('not_found');
    expect(health.sends).toBe(0);
    expect(health.hardBounces).toBeNull();
    expect(mockDb.outreachMessage.count).not.toHaveBeenCalled();
  });

  it('requires userId', async () => {
    await expect(getCampaignHealth({ sequenceId: 'seq-1', userId: '' })).rejects.toThrow(/userId is required/);
  });
});

describe('legacy campaign path (honest insufficient_data)', () => {
  it('surfaces the stored counter but refuses to attribute bounces without message linkage', async () => {
    mockDb.acquisitionCampaign.findFirst.mockResolvedValue({ sent: 250 });
    const health = await getCampaignHealth({ campaignId: 'camp-1', userId: 'u1' });
    expect(health.status).toBe('insufficient_data');
    expect(health.sends).toBe(250);
    expect(health.hardBounces).toBeNull();
    expect(health.hardBounceRate).toBe(0);
    expect(health.rawHardBounceRatio).toBeNull();
    expect(health.rule).toBe(CAMPAIGN_HEALTH_RULE);
    expect(health.limitations.join(' ')).toMatch(/no per-message linkage|cannot be attributed/i);
    expect(health.limitations.join(' ')).toMatch(/sequenceId/i);
    expect(mockDb.outreachMessage.count).not.toHaveBeenCalled();
    expect(mockDb.emailBounce.count).not.toHaveBeenCalled();
  });

  it('unknown campaign id is not_found', async () => {
    mockDb.acquisitionCampaign.findFirst.mockResolvedValue(null);
    const health = await getCampaignHealth({ campaignId: 'nope', userId: 'u1' });
    expect(health.status).toBe('not_found');
  });

  it('legacy lookup is also tenant-scoped', async () => {
    await getCampaignHealth({ campaignId: 'camp-1', userId: 'u2' });
    expect(mockDb.acquisitionCampaign.findFirst.mock.calls[0][0].where).toEqual({ id: 'camp-1', userId: 'u2' });
  });
});

describe('input validation', () => {
  it('requires exactly one of sequenceId/campaignId', async () => {
    await expect(getCampaignHealth({ userId: 'u1' })).rejects.toThrow(/sequenceId or campaignId/i);
    await expect(getCampaignHealth({ sequenceId: 's', campaignId: 'c', userId: 'u1' })).rejects.toThrow(
      /not both/i
    );
  });
});
