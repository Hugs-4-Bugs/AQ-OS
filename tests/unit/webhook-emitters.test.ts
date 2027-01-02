// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Unit Tests: Webhook Event Emitters (NEW-07)
// Covers: every emitter NEVER throws (even when publishEvent rejects),
// correct event types and payload shapes, and graceful tenant fields.
// ═══════════════════════════════════════════════════════════════════

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the outbound-webhook-service so no DB is touched; publishEvent is
// fully controlled (and rejects) to prove the never-throw guarantee.
vi.mock('@/lib/webhooks/outbound-webhook-service', () => ({
  publishEvent: vi.fn(),
}));

import {
  emitLeadCreated,
  emitLeadStageChanged,
  emitDealWon,
  emitDealLost,
} from '@/lib/webhooks/event-emitters';
import { publishEvent } from '@/lib/webhooks/outbound-webhook-service';

const mockPublish = publishEvent as ReturnType<typeof vi.fn>;

const lead = {
  id: 'lead-1',
  businessName: 'Cafe One',
  stage: 'contacted',
  source: 'api_v1',
  city: 'Lisbon',
  country: 'Portugal',
  niche: 'cafes',
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

const deal = {
  id: 'deal-1',
  leadId: 'lead-1',
  title: 'Website rebuild',
  finalPrice: 4200,
  currency: 'USD',
  status: 'accepted',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPublish.mockResolvedValue(undefined);
});

describe('emitLeadCreated', () => {
  it('publishes lead.created with the documented payload shape', async () => {
    await emitLeadCreated({ userId: 'user-1', orgId: 'org-1', lead });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    const arg = mockPublish.mock.calls[0][0];
    expect(arg.eventType).toBe('lead.created');
    expect(arg.userId).toBe('user-1');
    expect(arg.orgId).toBe('org-1');
    expect(arg.payload).toMatchObject({
      id: 'lead-1',
      businessName: 'Cafe One',
      stage: 'contacted',
      source: 'api_v1',
      city: 'Lisbon',
      country: 'Portugal',
      niche: 'cafes',
    });
    expect(typeof arg.payload.createdAt).toBe('string');
  });

  it('never throws when publishEvent rejects', async () => {
    mockPublish.mockRejectedValue(new Error('webhook db down'));
    await expect(
      emitLeadCreated({ userId: 'user-1', lead })
    ).resolves.toBeUndefined();
  });

  it('never throws when publishEvent rejects AND the dynamic import resolves late', async () => {
    mockPublish.mockRejectedValueOnce(new Error('transient'));
    mockPublish.mockResolvedValueOnce(undefined);
    await expect(emitLeadCreated({ userId: 'user-1', lead })).resolves.toBeUndefined();
  });
});

describe('emitLeadStageChanged', () => {
  it('publishes lead.stage_changed with from/to stages', async () => {
    await emitLeadStageChanged({
      userId: 'user-2',
      orgId: null,
      leadId: 'lead-7',
      fromStage: 'contacted',
      toStage: 'replied',
    });
    const arg = mockPublish.mock.calls[0][0];
    expect(arg.eventType).toBe('lead.stage_changed');
    expect(arg.payload).toMatchObject({
      id: 'lead-7',
      fromStage: 'contacted',
      toStage: 'replied',
    });
    expect(typeof arg.payload.changedAt).toBe('string');
  });

  it('never throws when publishEvent rejects', async () => {
    mockPublish.mockRejectedValue(new Error('nope'));
    await expect(
      emitLeadStageChanged({
        userId: 'user-2',
        leadId: 'lead-7',
        fromStage: 'a',
        toStage: 'b',
      })
    ).resolves.toBeUndefined();
  });
});

describe('emitDealWon', () => {
  it('publishes deal.won with the deal payload', async () => {
    await emitDealWon({ userId: 'user-3', orgId: 'org-3', deal, leadId: 'lead-1' });
    const arg = mockPublish.mock.calls[0][0];
    expect(arg.eventType).toBe('deal.won');
    expect(arg.orgId).toBe('org-3');
    expect(arg.payload).toMatchObject({
      id: 'deal-1',
      leadId: 'lead-1',
      title: 'Website rebuild',
      finalPrice: 4200,
      currency: 'USD',
      status: 'accepted',
    });
  });

  it('falls back to the deal.leadId when leadId is not given', async () => {
    await emitDealWon({ userId: 'user-3', deal });
    expect(mockPublish.mock.calls[0][0].payload.leadId).toBe('lead-1');
  });

  it('never throws when publishEvent rejects', async () => {
    mockPublish.mockRejectedValue(new Error('kaboom'));
    await expect(emitDealWon({ userId: 'user-3', deal })).resolves.toBeUndefined();
  });
});

describe('emitDealLost', () => {
  it('publishes deal.lost with the deal payload', async () => {
    await emitDealLost({
      userId: 'user-3',
      orgId: null,
      deal: { ...deal, status: 'rejected' },
      leadId: 'lead-1',
    });
    const arg = mockPublish.mock.calls[0][0];
    expect(arg.eventType).toBe('deal.lost');
    expect(arg.payload).toMatchObject({
      id: 'deal-1',
      leadId: 'lead-1',
      status: 'rejected',
    });
  });

  it('never throws when publishEvent rejects', async () => {
    mockPublish.mockRejectedValue(new Error('dead webhook'));
    await expect(
      emitDealLost({ userId: 'user-3', deal: { ...deal, status: 'rejected' } })
    ).resolves.toBeUndefined();
  });
});
