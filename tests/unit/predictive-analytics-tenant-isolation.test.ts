import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  orgMemberFindFirst: vi.fn(),
  leadFindFirst: vi.fn(),
  leadFindMany: vi.fn(),
  predictionFindFirst: vi.fn(),
  predictionCreate: vi.fn(),
  predictionUpdate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    user: { findUnique: state.userFindUnique },
    orgMember: { findFirst: state.orgMemberFindFirst },
    lead: { findFirst: state.leadFindFirst, findMany: state.leadFindMany },
    analyticsPrediction: {
      findFirst: state.predictionFindFirst,
      create: state.predictionCreate,
      update: state.predictionUpdate,
    },
  },
}));

import {
  predictConversionProbability,
  predictCloseProbability,
  predictExpectedRevenue,
  predictLeadVelocity,
} from '@/lib/predictive-analytics-engine';

function predictionRecord(data: Record<string, unknown>) {
  const now = new Date();
  return {
    id: 'prediction-1',
    userId: data.userId,
    category: data.category,
    predictionType: data.predictionType,
    targetEntityId: data.targetEntityId ?? null,
    predictedValue: data.predictedValue,
    confidence: data.confidence,
    modelVersion: data.modelVersion ?? '1.0',
    inputData: data.inputData ?? null,
    predictionHorizon: data.predictionHorizon ?? null,
    actualValue: null,
    actualizedAt: null,
    expiresAt: data.expiresAt ?? null,
    createdAt: now,
    updatedAt: now,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.userFindUnique.mockResolvedValue({ orgId: 'workspace-stale', isActive: true });
  state.orgMemberFindFirst.mockResolvedValue(null);
  state.leadFindFirst.mockResolvedValue(null);
  state.leadFindMany.mockResolvedValue([]);
  state.predictionFindFirst.mockResolvedValue(null);
  state.predictionCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) =>
    predictionRecord(data));
});

describe('predictive analytics workspace tenant isolation', () => {
  it('does not resolve another workspace lead for a user with only a stale orgId', async () => {
    await predictConversionProbability('user-a', 'lead-b');

    expect(state.orgMemberFindFirst).toHaveBeenCalledWith({
      where: { userId: 'user-a', orgId: 'workspace-stale', status: 'active' },
      select: { orgId: true },
    });
    expect(state.leadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'lead-b',
        isActive: true,
        OR: [{ userId: 'user-a' }],
      },
    }));
  });

  it('allows only the caller owner scope and their currently active workspace for close predictions', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-current' });

    await predictCloseProbability('user-a', 'lead-b');

    expect(state.leadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'lead-b',
        isActive: true,
        OR: [{ userId: 'user-a' }, { orgId: 'workspace-current' }],
      },
    }));
  });

  it('uses active membership for aggregate revenue and velocity queries', async () => {
    state.orgMemberFindFirst.mockResolvedValue({ orgId: 'workspace-current' });

    await predictExpectedRevenue('user-a');
    await predictLeadVelocity('user-a');

    expect(state.leadFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({
        OR: [{ userId: 'user-a' }, { orgId: 'workspace-current' }],
      }),
    }));
    expect(state.leadFindMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({
        OR: [{ userId: 'user-a' }, { orgId: 'workspace-current' }],
      }),
    }));
  });
});
