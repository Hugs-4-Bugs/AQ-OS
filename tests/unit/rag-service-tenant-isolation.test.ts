import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  fileContextCreate: vi.fn(),
  fileContextFindMany: vi.fn(),
  resolveLead: vi.fn(),
  generateEmbedding: vi.fn(),
  cosineSimilarity: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    fileContext: {
      create: state.fileContextCreate,
      findMany: state.fileContextFindMany,
    },
  },
}));

vi.mock('@/lib/lead-resolution', () => ({
  resolveLeadForExecution: state.resolveLead,
}));

vi.mock('@/lib/vector-search-service', () => ({
  generateEmbedding: state.generateEmbedding,
  computeCosineSimilarity: state.cosineSimilarity,
}));

import {
  ingestFromText,
  ingestFromUrl,
  retrieveRelevantChunks,
} from '@/lib/rag-service';

describe('RAG FileContext tenant isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.resolveLead.mockResolvedValue({
      ok: true,
      lead: { id: 'lead-a', userId: 'user-a', orgId: null },
    });
    state.generateEmbedding.mockResolvedValue([0.25, 0.75]);
    state.cosineSimilarity.mockReturnValue(0.9);
    state.fileContextCreate.mockResolvedValue({ id: 'file-context-a' });
    state.fileContextFindMany.mockResolvedValue([]);
  });

  it('rejects text ingestion when the selected lead belongs to another user', async () => {
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });

    await expect(
      ingestFromText('private content', 'notes.txt', 'user-b', { leadId: 'lead-a' })
    ).rejects.toThrow('LEAD_ACCESS_DENIED');

    expect(state.fileContextCreate).not.toHaveBeenCalled();
    expect(state.generateEmbedding).not.toHaveBeenCalled();
  });

  it('stores text only after resolving the lead through the authenticated owner scope', async () => {
    await ingestFromText('private content', 'notes.txt', 'user-a', { leadId: 'lead-a' });

    expect(state.resolveLead).toHaveBeenCalledWith('user-a', 'lead-a');
    expect(state.fileContextCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        userId: 'user-a',
        leadId: 'lead-a',
      }),
    }));
  });

  it('rejects an unauthorized lead association before URL fetching', async () => {
    state.resolveLead.mockResolvedValue({
      ok: false,
      reason: 'LEAD_ACCESS_DENIED',
      userMessage: 'Lead not found',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      ingestFromUrl('https://example.test/notes', 'user-b', { leadId: 'lead-a' })
    ).rejects.toThrow('LEAD_ACCESS_DENIED');

    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('fails closed rather than retrieving every account file when userId is missing', async () => {
    await expect(retrieveRelevantChunks('quarterly pipeline')).resolves.toEqual([]);

    expect(state.generateEmbedding).not.toHaveBeenCalled();
    expect(state.fileContextFindMany).not.toHaveBeenCalled();
  });

  it('always applies the authenticated user predicate to RAG retrieval', async () => {
    await retrieveRelevantChunks('quarterly pipeline', {
      userId: 'user-a',
      leadId: 'lead-a',
    });

    expect(state.resolveLead).toHaveBeenCalledWith('user-a', 'lead-a');
    expect(state.fileContextFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-a', leadId: 'lead-a' },
    }));
  });
});
