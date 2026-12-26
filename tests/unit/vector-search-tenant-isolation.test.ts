import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  leadFindFirst: vi.fn(),
  leadFindMany: vi.fn(),
  leadUpdateMany: vi.fn(),
  chatCreate: vi.fn(),
  zaiCreate: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    lead: {
      findFirst: state.leadFindFirst,
      findMany: state.leadFindMany,
      updateMany: state.leadUpdateMany,
    },
  },
}));

vi.mock('z-ai-web-dev-sdk', () => ({
  default: { create: state.zaiCreate },
}));

import { indexLeadEmbedding, reindexAll } from '@/lib/vector-search-service';

describe('vector lead indexing tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.leadFindFirst.mockResolvedValue({
      id: 'lead-a',
      userId: 'user-a',
      isActive: true,
      deletedAt: null,
      businessName: 'Example Clinic',
      ownerName: 'Owner',
      niche: 'Healthcare',
      city: 'Bengaluru',
      country: 'India',
      stage: 'discovered',
      websiteQuality: null,
      digitalWeaknesses: null,
      opportunityNotes: null,
      scoreReasoning: null,
      notes: JSON.stringify({ notes: 'keep me' }),
    });
    state.leadFindMany.mockResolvedValue([{ id: 'lead-a' }]);
    state.leadUpdateMany.mockResolvedValue({ count: 1 });
    state.chatCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(new Array(64).fill(0.25)) } }],
    });
    state.zaiCreate.mockResolvedValue({
      chat: { completions: { create: state.chatCreate } },
    });
  });

  it('does not read or index a lead that is not owned by the supplied user', async () => {
    state.leadFindFirst.mockResolvedValue(null);

    await expect(indexLeadEmbedding('lead-a', 'user-b')).resolves.toBe(false);

    expect(state.leadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'lead-a', userId: 'user-b', isActive: true, deletedAt: null },
    }));
    expect(state.zaiCreate).not.toHaveBeenCalled();
    expect(state.leadUpdateMany).not.toHaveBeenCalled();
  });

  it('rechecks owner scope on the embedding write', async () => {
    await expect(indexLeadEmbedding('lead-a', 'user-a')).resolves.toBe(true);

    expect(state.leadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'lead-a', userId: 'user-a', isActive: true, deletedAt: null },
    }));
    expect(state.leadUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'lead-a', userId: 'user-a', isActive: true, deletedAt: null },
    }));
  });

  it('passes the authenticated owner through the bulk reindex path', async () => {
    const result = await reindexAll('user-a');

    expect(result).toEqual({ total: 1, indexed: 1, failed: 0 });
    expect(state.leadFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-a', isActive: true },
    }));
    expect(state.leadFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'lead-a', userId: 'user-a', isActive: true, deletedAt: null },
    }));
  });
});
